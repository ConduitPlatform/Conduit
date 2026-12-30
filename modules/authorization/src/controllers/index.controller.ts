import { ConduitGrpcSdk, DatabaseOperations } from '@conduitplatform/grpc-sdk';
import { groupBy, isEqual } from 'lodash-es';
import {
  ActorIndex,
  ObjectIndex,
  Permission,
  Relationship,
  ResourceDefinition,
} from '../models/index.js';
import {
  actorIndexColumns,
  computeRelationTuple,
  constructObjectIndex,
  hasSeparator,
  objectIndexColumns,
  parseRelationTuple,
  relationColumns,
  splitEntity,
  splitResource,
  typeOf,
} from '../utils/index.js';
import { inTime } from '../utils/inTime.js';
import {
  BATCH_SIZE,
  createMissingRows,
  findCopies,
  uniqueRows,
} from '../utils/objectIndexRows.js';
import {
  Definitions,
  misledOf,
  outdatedOf,
  Relation,
  relationPages,
  rowsOf,
  TooManyPathsError,
} from '../utils/relationPaths.js';
import { RuleCache } from './cache.controller.js';
import { QueueController } from './queue.controller.js';

/** The definitions that every row was last checked against. */
const CHECKED_KEY = 'authorization:checked-definitions';
const tupleOf = ({ subject, relation, object }: Relation) =>
  computeRelationTuple(subject, relation, object);
const entityOf = ({ object, relation }: Relation) => `${object}#${relation}`;
const inheritedThrough = (relations: Relation[]) => ({
  $or: relations.map(relation => ({ inheritanceTree: tupleOf(relation) })),
});

const CHECK_INTERVAL_MS = 10 * 60 * 1000;

export class IndexController {
  private static _instance: IndexController;
  private static readonly ENTITY_CHUNK_SIZE = 250;
  private static readonly REINDEX_PAGE_SIZE = 1000;
  /** So many rows are deleted at once, unless they are those of a single relation. */
  private static readonly REMOVED_ROWS = 5000;

  /** The last pass over all rows, and the one that waits for it. */
  private pass: Promise<unknown> = Promise.resolve();
  private nextPass?: Promise<string>;
  private watch?: NodeJS.Timeout;

  private constructor(private readonly grpcSdk: ConduitGrpcSdk) {}

  private chunkArray<T>(items: T[], chunkSize: number): T[][] {
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += chunkSize) {
      chunks.push(items.slice(i, i + chunkSize));
    }
    return chunks;
  }

  private uniqueEntities(entities: string[]) {
    return [...new Set(entities.filter(entity => !!entity))];
  }

  private async resolveActorEntities(subject: string) {
    const subjectIndexes = await ActorIndex.getInstance().findMany({
      subject: subject,
    });
    return this.uniqueEntities(subjectIndexes.map(index => index.entity));
  }

  private extractResourceId(subjectPermissionTuple: string) {
    return splitResource(splitEntity(subjectPermissionTuple)[0])[1];
  }

  private async findChunkedByEntities<T>(
    entities: string[],
    fetchChunk: (entities: string[]) => Promise<T[]>,
    identity: (item: T) => string,
  ) {
    const uniqueEntities = this.uniqueEntities(entities);
    if (!uniqueEntities.length) return [];
    if (uniqueEntities.length <= IndexController.ENTITY_CHUNK_SIZE) {
      return fetchChunk(uniqueEntities);
    }

    const merged: T[] = [];
    const seen = new Set<string>();
    for (const chunk of this.chunkArray(
      uniqueEntities,
      IndexController.ENTITY_CHUNK_SIZE,
    )) {
      const chunkResults = await fetchChunk(chunk);
      for (const result of chunkResults) {
        const key = identity(result);
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(result);
      }
    }
    return merged;
  }

  private findObjectIndexesByEntities(
    baseQuery: Record<string, unknown>,
    entities: string[],
  ) {
    return this.findChunkedByEntities(
      entities,
      chunk =>
        ObjectIndex.getInstance().findMany({
          ...baseQuery,
          entity: { $in: chunk },
        }),
      result =>
        `${result.subject}|${result.entity}|${(result.inheritanceTree ?? []).join(',')}`,
    );
  }

  static getInstance(grpcSdk?: ConduitGrpcSdk) {
    if (IndexController._instance) return IndexController._instance;
    if (grpcSdk) {
      return (IndexController._instance = new IndexController(grpcSdk));
    }
    throw new Error('No grpcSdk instance provided!');
  }

  /** Adds the rows that a definition gives; `checkRows` removes those it does not give. */
  async reIndexResource(resource: string) {
    ConduitGrpcSdk.Logger.info(
      `Resource ${resource} was modified, scheduling re-indexing`,
    );
    // Paged by _id so a resource with many relations is never loaded in one read.
    let lastId: string | undefined;
    for (;;) {
      const relations = await Relationship.getInstance().findMany(
        {
          $or: [{ subjectType: resource }, { resourceType: resource }],
          ...(lastId ? { _id: { $gt: lastId } } : {}),
        },
        {
          select: '_id subject relation resource',
          sort: { _id: 1 },
          limit: IndexController.REINDEX_PAGE_SIZE,
          readPreference: 'primary',
        },
      );
      if (relations.length === 0) break;
      await QueueController.getInstance().addRelationIndexJob(
        relations.map(r => ({
          subject: r.subject,
          relation: r.relation,
          object: r.resource,
        })),
      );
      if (relations.length < IndexController.REINDEX_PAGE_SIZE) break;
      lastId = relations[relations.length - 1]._id;
    }
  }

  /** Writes the rows of the permissions that an object gives to its own relations. */
  private async createDirectRows(object: string) {
    for (;;) {
      const definition = await this.definitionOf(object);
      const rows = Object.entries(definition.permissions ?? {}).flatMap(
        ([permission, roles]) =>
          roles
            .filter(role => !role.includes('->'))
            .map(role => constructObjectIndex(object, permission, role, object, [])),
      );
      const created = await createMissingRows(uniqueRows(rows));
      const others = await this.directRowsBeside(object, rows);
      if (!created.length && !others.length) return definition;
      // The definition may have been replaced, and the rows of the old one deleted, just
      // before these were written. If it was not, the others are no rows of a newer one.
      const current = await this.definitionOf(object);
      if (!isEqual(current.permissions, definition.permissions)) continue;
      if (others.length) {
        await ObjectIndex.getInstance().deleteMany({
          _id: { $in: others.map(row => row._id) },
        });
        // A definition that was stored just before may give them.
        continue;
      }
      return definition;
    }
  }

  /** The stored rows of the permissions that an object gives itself, without the given. */
  private async directRowsBeside(object: string, rows: Partial<ObjectIndex>[]) {
    const keyOf = (row: Partial<ObjectIndex>) => `${row.subject}|${row.entity}`;
    const given = new Set(rows.map(keyOf));
    const stored = await ObjectIndex.getInstance().findMany(
      {
        // Every permission, also one that the definition no longer has: they start with a
        // letter. A range is what each database has an index for. Where its order leaves
        // the # out, as that of Postgres does, one from `#` on has all of `Doc:10` for
        // `Doc:1`.
        subject: { $gte: `${object}#9zzz`, $lte: `${object}#zzzz` },
        $or: [{ inheritanceTree: [] }, { inheritanceTree: { $exists: false } }],
      },
      { select: '_id subject subjectPermission entity', readPreference: 'primary' },
    );
    return stored.filter(
      row =>
        // the range can still hold the rows of similar ids
        row.subject === `${object}#${row.subjectPermission}` && !given.has(keyOf(row)),
    );
  }

  private async definitionOf(object: string) {
    const name = typeOf(object);
    const definition = await ResourceDefinition.getInstance().findOne(
      { name },
      { readPreference: 'primary' },
    );
    // it is being defined; the job is tried again
    if (!definition) throw new Error(`Resource type ${name} is not defined`);
    return definition;
  }

  /** Indexes a stored relation. Running it again, or twice at once, changes nothing. */
  async constructRelationIndex(subject: string, relation: string, object: string) {
    // relations can only be created between actors and resources
    // object indexes represent relations between actors and permissions on resources
    const objectDefinition = await this.createDirectRows(object);
    const achievedPermissions: string[] = [];
    const relatedPermissions: { [key: string]: string[] } = {};
    for (const [permission, roles] of Object.entries(
      objectDefinition.permissions ?? {},
    )) {
      if (roles.some(role => !role.includes('->'))) achievedPermissions.push(permission);
      for (const role of roles) {
        const [relatedSubject, action] = role.split('->');
        if (!action || relation !== relatedSubject) continue;
        relatedPermissions[action] = [
          ...new Set([...(relatedPermissions[action] ?? []), permission]),
        ];
      }
    }
    // nothing is inherited through the other relations
    if (Object.keys(relatedPermissions).length > 0) {
      await QueueController.getInstance().addPossibleConnectionJob(
        object,
        subject,
        relation,
        relatedPermissions,
        achievedPermissions,
      );
    }
    // Last, because it tells `createRelation` that nothing above is left to do.
    const found = await ActorIndex.getInstance().findOne(
      { subject: subject, entity: `${object}#${relation}` },
      { readPreference: 'primary' },
    );
    if (!found) {
      const entity = `${object}#${relation}`;
      await ActorIndex.getInstance().create({
        subject,
        entity,
        ...actorIndexColumns(subject, entity),
      });
    }
    if (!(await this.findStored(subject, relation, object))) {
      await this.settleRemoval([{ subject, relation, object }]);
    }
  }

  /** The relation as it is stored: a database may ignore the case of its ids. */
  async findStored(
    subject: string,
    relation: string,
    object: string,
  ): Promise<Relation | undefined> {
    const stored = await Relationship.getInstance().findOne(
      { computedTuple: computeRelationTuple(subject, relation, object) },
      { readPreference: 'primary' },
    );
    if (!stored) return;
    return {
      subject: stored.subject,
      relation: stored.relation,
      object: stored.resource,
    };
  }

  /**
   * Deletes the indexes of relations, and returns the entities (`Doc:1#owner`) whose direct
   * rows went too. Once the relations are gone, `settleRemoval` has to follow.
   */
  async removeRelations(relations: Relation[], db?: DatabaseOperations) {
    await this.removeRelationRows(relations, db);
    // When no other edges of this type remain on the object, drop base ObjectIndex rows for
    // this entity (the relations themselves may still be there)
    const emptied: string[] = [];
    for (const [entity, removed] of Object.entries(groupBy(relations, entityOf))) {
      const [{ object, relation }] = removed;
      const remaining = await Relationship.getInstance().countDocuments(
        {
          resource: object,
          relation,
          subject: { $nin: removed.map(({ subject }) => subject) },
        },
        { transaction: db },
      );
      if (remaining === 0) emptied.push(entity);
    }
    if (emptied.length) {
      await ObjectIndex.getInstance().deleteMany(
        {
          entity: { $in: emptied },
          $or: [{ inheritanceTree: [] }, { inheritanceTree: { $exists: false } }],
        },
        { transaction: db },
      );
    }
    return emptied;
  }

  /** Whether more rows are inherited through these relations than should go at once. */
  async hasManyRows(relations: Relation[]) {
    const beyond = await ObjectIndex.getInstance().findMany(inheritedThrough(relations), {
      select: '_id',
      skip: IndexController.REMOVED_ROWS,
      limit: 1,
      readPreference: 'primary',
    });
    return beyond.length > 0;
  }

  private async removeRelationRows(relations: Relation[], db?: DatabaseOperations) {
    // delete applicable actor indexes
    await ActorIndex.getInstance().deleteMany(
      { $or: relations.map(r => ({ subject: r.subject, entity: entityOf(r) })) },
      { transaction: db },
    );
    // delete object indexes that were created due to these relations
    await ObjectIndex.getInstance().deleteMany(inheritedThrough(relations), {
      transaction: db,
    });
  }

  /**
   * Cleans up after relations that are no longer stored. A job writes rows first and then
   * checks that their relations are still stored; a removal deletes the relations first and
   * then, here, the rows. Whichever comes last deletes rows that must not stay.
   */
  async settleRemoval(relations: Relation[], emptied = relations.map(entityOf)) {
    await this.removeRelationRows(relations);
    // Created again in the meantime: their new rows may be among the deleted ones.
    const again = await Relationship.getInstance().findMany(
      { computedTuple: { $in: relations.map(tupleOf) } },
      { select: 'subject relation resource', readPreference: 'primary' },
    );
    const stored = again.map(({ subject, relation, resource }) => ({
      subject,
      relation,
      object: resource,
    }));
    if (stored.length) {
      await QueueController.getInstance(this.grpcSdk).addRelationIndexJob(stored);
    }
    const indexed = new Set(stored.map(entityOf));
    for (const entity of new Set(emptied)) {
      if (indexed.has(entity)) continue;
      const [object, relation] = splitEntity(entity);
      if (await this.hasRelations(object, { relation })) {
        await this.createDirectRows(object);
      }
    }
  }

  private async hasRelations(object: string, filter: { relation?: string } = {}) {
    // As in `relationPages`: without a range and a sort Postgres can read the whole table.
    // Sorting by `_id` too would make it read every relation of the object.
    const found = await Relationship.getInstance().findMany(
      { resource: { $gte: object, $lte: object }, ...filter },
      { select: '_id', sort: { resource: 1 }, limit: 1, readPreference: 'primary' },
    );
    return found.length > 0;
  }

  /**
   * Deletes those of the given rows whose relations were deleted, together with every other
   * row of these relations. Returns the relations.
   */
  async removeUnbacked(rows: Pick<Partial<ObjectIndex>, 'inheritanceTree'>[]) {
    const gone: string[] = [];
    const tuples = [...new Set(rows.flatMap(row => row.inheritanceTree ?? []))];
    for (const chunk of this.chunkArray(tuples, IndexController.ENTITY_CHUNK_SIZE)) {
      for (const tuple of await this.notStored(chunk)) {
        await this.settleRemoval([parseRelationTuple(tuple)]);
        gone.push(tuple);
      }
    }
    return gone;
  }

  /** Those of the relations, given as tuples, that are not stored. */
  private async notStored(tuples: string[]) {
    const found = new Set(await this.storedOf(tuples));
    return tuples.filter(tuple => !found.has(tuple));
  }

  /** The stored relations with these tuples: a database may ignore the case of their ids. */
  private async storedOf(tuples: string[]) {
    const stored = await Relationship.getInstance().findMany(
      { computedTuple: { $in: tuples } },
      { select: 'computedTuple', readPreference: 'primary' },
    );
    return stored.map(({ computedTuple }) => computedTuple);
  }

  /**
   * Deletes those of the given rows that the definitions do not give. A definition is stored
   * before all rows are checked, and a job writes rows before it checks them here: whichever
   * comes last deletes the rows of an old definition. Returns the deleted ones.
   */
  async removeOutdated<T extends Partial<ObjectIndex>>(rows: T[]) {
    const outdated = await outdatedOf(rows);
    if (!outdated.length) return outdated;
    const stored = outdated[0]._id ? outdated : await findCopies(outdated);
    await ObjectIndex.getInstance().deleteMany({
      _id: { $in: stored.map(row => row._id) },
    });
    // A definition stored in the meantime may give them, and its jobs found them in place.
    const still = new Set(await outdatedOf(outdated));
    const givenAgain = outdated.filter(row => !still.has(row));
    const paths = givenAgain.map(row => row.inheritanceTree ?? []);
    await this.indexAgain(paths.filter(path => path.length).map(path => path.at(-1)!));
    const direct = givenAgain.filter(row => !row.inheritanceTree?.length);
    for (const object of new Set(direct.map(row => splitEntity(row.subject!)[0]))) {
      await this.createDirectRows(object);
    }
    return outdated;
  }

  private async indexAgain(tuples: string[]) {
    if (!tuples.length) return;
    await QueueController.getInstance(this.grpcSdk).addRelationIndexJob(
      [...new Set(tuples)].map(parseRelationTuple),
    );
  }

  /** Those of the given rows that need a relation which is not stored, and these relations. */
  private async unstoredOf<T>(rows: T[], tuplesOf: (row: T) => string[]) {
    const gone = new Set<string>();
    const tuples = [...new Set(rows.flatMap(tuplesOf))];
    for (const chunk of this.chunkArray(tuples, IndexController.REINDEX_PAGE_SIZE)) {
      for (const tuple of await this.notStored(chunk)) gone.add(tuple);
    }
    const unstored = rows.filter(row => tuplesOf(row).some(tuple => gone.has(tuple)));
    return { unstored, gone: [...gone] };
  }

  /**
   * Deletes those of the given rows that need a relation which is not stored. Unlike
   * `removeUnbacked` it does not search the index for each relation: there can be many.
   */
  private async removeUnstored<T extends { _id: string }>(
    model: { deleteMany(query: object): Promise<unknown> },
    rows: T[],
    tuplesOf: (row: T) => string[],
  ) {
    const { unstored, gone } = await this.unstoredOf(rows, tuplesOf);
    if (!unstored.length) return;
    await model.deleteMany({ _id: { $in: unstored.map(row => row._id) } });
    // as in `settleRemoval`; also those that are stored with ids in another case
    for (const chunk of this.chunkArray(gone, IndexController.REINDEX_PAGE_SIZE)) {
      await this.indexAgain(await this.storedOf(chunk));
    }
  }

  /**
   * Writes the rows of the given objects that are missing. Some earlier versions stored one
   * row for several ways to the same access, so the others have to be there before that one
   * is deleted: also if this instance stops in between, as nothing tells then that they are
   * missing.
   */
  private async indexOtherWays(objects: string[]): Promise<void> {
    if (!objects.length) return;
    try {
      for await (const computed of rowsOf(objects, BATCH_SIZE)) {
        const rows = await this.withoutUnknown(uniqueRows(computed));
        // as the job of a relation does
        await createMissingRows(rows);
        await this.removeUnbacked(rows);
        await this.removeOutdated(rows);
      }
    } catch (e) {
      if (!(e instanceof TooManyPathsError)) throw e;
      if (objects.length > 1) {
        const half = Math.ceil(objects.length / 2);
        await this.indexOtherWays(objects.slice(0, half));
        return this.indexOtherWays(objects.slice(half));
      }
      // The job of each relation finds fewer, and one that fails does not end the check.
      for await (const page of relationPages('resource', objects)) {
        await this.indexAgain(
          page.map(r => computeRelationTuple(r.subject, r.relation, r.resource)),
        );
      }
    }
  }

  /** Without the direct rows of objects that no relation has made known to the index. */
  private async withoutUnknown(rows: Partial<ObjectIndex>[]) {
    const direct = rows.filter(row => !row.inheritanceTree?.length);
    if (!direct.length) return rows;
    const keyOf = (row: Partial<ObjectIndex>) => `${row.subject}|${row.entity}`;
    const stored = new Set((await findCopies(direct)).map(keyOf));
    const missing = direct.filter(row => !stored.has(keyOf(row)));
    const unknown = new Set<string>();
    for (const object of new Set(missing.map(row => splitEntity(row.subject!)[0]))) {
      if (!(await this.hasRelations(object))) unknown.add(object);
    }
    return rows.filter(row => !unknown.has(splitEntity(row.subject!)[0]));
  }

  /**
   * Removes every row that the definitions do not give. Any row can depend on any of them,
   * and one pass costs less than to search for those that do. Whoever asks during a pass
   * gets the next one, which reads the definitions as they are then. With `relationsOf` the
   * rows through a type, or all if it names none, are compared with the stored relations
   * too: a type that was deleted may be defined again, but its relations are gone.
   */
  async checkRows(relationsOf?: { type?: string }) {
    const checked = await (relationsOf
      ? this.checkAllRows(relationsOf)
      : this.shareNextPass());
    const remember = async () => {
      // Redis has lost it, and with it jobs: that takes a check of everything.
      const everything = relationsOf && !relationsOf.type;
      if (!everything && !(await this.grpcSdk.state!.getKey(CHECKED_KEY))) return;
      await this.grpcSdk.state!.setKey(CHECKED_KEY, checked);
    };
    // not part of the pass: the next one does not wait for Redis
    await inTime(
      Promise.all([RuleCache.invalidateGlobal(this.grpcSdk), remember()]),
    ).catch(e =>
      ConduitGrpcSdk.Logger.warn(`Decisions made before the check stay cached: ${e}`),
    );
  }

  private shareNextPass() {
    const start = () => {
      this.nextPass = undefined;
      return this.checkAllRows();
    };
    if (!this.nextPass) this.pass = this.nextPass = this.pass.then(start, start);
    return this.nextPass;
  }

  private async checkAllRows(relationsOf?: { type?: string }) {
    const versions = await Definitions.versions();
    const { type } = relationsOf ?? {};
    const isThroughType = (tuple: string) => {
      const { subject, object } = parseRelationTuple(tuple);
      return [subject, object].some(resource => resource.startsWith(`${type}:`));
    };
    const complete = new Set<string>();
    let lastId: string | undefined;
    for (;;) {
      const rows = await ObjectIndex.getInstance().findMany(
        lastId ? { _id: { $gt: lastId } } : {},
        {
          select: '_id subject entity inheritanceTree',
          sort: { _id: 1 },
          limit: IndexController.REINDEX_PAGE_SIZE,
          readPreference: 'primary',
        },
      );
      const outdated = new Set(await outdatedOf(rows));
      const tuplesOf = (row: ObjectIndex) => row.inheritanceTree ?? [];
      const compared = rows.filter(
        row =>
          relationsOf &&
          !outdated.has(row) &&
          (!type || tuplesOf(row).some(isThroughType)),
      );
      const { unstored } = await this.unstoredOf(compared, tuplesOf);
      if (relationsOf && !type) {
        const misled = await misledOf(compared);
        const objects = this.uniqueEntities(
          [...outdated, ...unstored, ...misled].map(row => splitEntity(row.subject)[0]),
        ).filter(object => !complete.has(object));
        for (const chunk of this.chunkArray(objects, IndexController.ENTITY_CHUNK_SIZE)) {
          await this.indexOtherWays(chunk);
          chunk.forEach(object => complete.add(object));
        }
        if (misled.length) {
          await ObjectIndex.getInstance().deleteMany({
            _id: { $in: misled.map(row => row._id) },
          });
        }
        await this.correctColumns(
          ObjectIndex.getInstance(),
          rows.filter(row =>
            [row.subject, row.entity].map(e => splitEntity(e)[0]).some(hasSeparator),
          ),
          row => objectIndexColumns(row.subject, row.entity),
        );
      }
      await this.removeOutdated([...outdated]);
      await this.removeUnstored(ObjectIndex.getInstance(), unstored, tuplesOf);
      if (rows.length < IndexController.REINDEX_PAGE_SIZE) break;
      lastId = rows[rows.length - 1]._id;
    }
    return JSON.stringify(versions);
  }

  /**
   * Stores the ids of the given rows as they are: versions up to 0.17.0-alpha.14 cut those
   * with a `:` or `#`, and lists of the resources that a subject can access show them.
   */
  private async correctColumns<T extends { _id: string }>(
    model: { updateMany(query: object, columns: object): Promise<unknown> },
    rows: T[],
    columnsOf: (row: T) => object,
  ) {
    const byColumns = new Map<string, string[]>();
    for (const row of rows) {
      const columns = JSON.stringify(columnsOf(row));
      byColumns.set(columns, [...(byColumns.get(columns) ?? []), row._id]);
    }
    for (const [columns, ids] of byColumns) {
      await model.updateMany({ _id: { $in: ids } }, JSON.parse(columns));
    }
  }

  /**
   * `correctColumns` for every relation and permission. The relations are indexed again:
   * their jobs took some resources for others, and access is missing there.
   */
  async correctRelations() {
    for (const model of [Relationship.getInstance(), Permission.getInstance()]) {
      let lastId: string | undefined;
      for (;;) {
        const rows: (Relationship | Permission)[] = await model.findMany(
          lastId ? { _id: { $gt: lastId } } : {},
          {
            select: '_id subject resource computedTuple',
            sort: { _id: 1 },
            limit: IndexController.REINDEX_PAGE_SIZE,
            readPreference: 'primary',
          },
        );
        const cut = rows.filter(row => [row.subject, row.resource].some(hasSeparator));
        if (model instanceof Relationship) {
          await this.indexAgain(cut.map(row => row.computedTuple));
        }
        await this.correctColumns(model, cut, row =>
          relationColumns(row.subject, row.resource),
        );
        if (rows.length < IndexController.REINDEX_PAGE_SIZE) break;
        lastId = rows[rows.length - 1]._id;
      }
    }
  }

  /** Calls `checkRowsOnce` now and then: another instance can stop, or be an earlier version. */
  async watchRows() {
    const check = () =>
      this.checkRowsOnce().catch(e =>
        ConduitGrpcSdk.Logger.error(`Index rows were not checked: ${e}`),
      );
    this.watch ??= setInterval(check, CHECK_INTERVAL_MS).unref();
    await check();
  }

  /**
   * Has every row checked if the definitions are not those of the last check: they may have
   * been changed by a version that left rows behind, or just before an instance stopped and
   * Redis lost its jobs.
   */
  async checkRowsOnce() {
    const checked = await this.grpcSdk.state!.getKey(CHECKED_KEY);
    if (checked === JSON.stringify(await Definitions.versions())) return;
    await QueueController.getInstance(this.grpcSdk).addRowCheck('now');
  }

  /** `removeUnbacked` and `removeOutdated` for every row inherited through a relation. */
  async recheckRows(subject: string, relation: string, object: string) {
    let lastId: string | undefined;
    for (;;) {
      const rows = await ObjectIndex.getInstance().findMany(
        {
          inheritanceTree: computeRelationTuple(subject, relation, object),
          ...(lastId ? { _id: { $gt: lastId } } : {}),
        },
        {
          select: '_id subject entity inheritanceTree',
          sort: { _id: 1 },
          limit: IndexController.REINDEX_PAGE_SIZE,
          readPreference: 'primary',
        },
      );
      await this.removeUnbacked(rows);
      await this.removeOutdated(rows);
      if (rows.length < IndexController.REINDEX_PAGE_SIZE) return;
      lastId = rows[rows.length - 1]._id;
    }
  }

  /** Deletes the ActorIndex rows, of a type on either side or all, whose relations are gone. */
  async removeActors(type?: string) {
    const tuplesOf = ({ subject, entity }: ActorIndex) => {
      const [object, relation] = splitEntity(entity);
      return [computeRelationTuple(subject, relation!, object)];
    };
    let lastId: string | undefined;
    for (;;) {
      const rows = await ActorIndex.getInstance().findMany(
        {
          ...(type ? { $or: [{ subjectType: type }, { entityType: type }] } : {}),
          ...(lastId ? { _id: { $gt: lastId } } : {}),
        },
        {
          select: '_id subject entity',
          sort: { _id: 1 },
          limit: IndexController.REINDEX_PAGE_SIZE,
          readPreference: 'primary',
        },
      );
      await this.removeUnstored(ActorIndex.getInstance(), rows, tuplesOf);
      if (!type) {
        await this.correctColumns(
          ActorIndex.getInstance(),
          rows.filter(row =>
            [row.subject, splitEntity(row.entity)[0]].some(hasSeparator),
          ),
          row => actorIndexColumns(row.subject, row.entity),
        );
      }
      if (rows.length < IndexController.REINDEX_PAGE_SIZE) return;
      lastId = rows[rows.length - 1]._id;
    }
  }

  async findInheritedActions(subject: string, resource: string, actions: string[]) {
    const inherited = new Set<string>();
    if (actions.length === 0) return inherited;

    const actionByIndexedSubject = new Map(
      actions.map(action => [`${resource}#${action}`, action]),
    );
    const objectIndexes = await ObjectIndex.getInstance().findMany({
      subject: { $in: [...actionByIndexedSubject.keys()] },
    });
    const entitiesByAction = new Map<string, string[]>();
    for (const index of objectIndexes) {
      const action = actionByIndexedSubject.get(index.subject);
      if (!action) continue;
      if (index.entity === '*') {
        inherited.add(action);
        continue;
      }
      const entities = entitiesByAction.get(action) ?? [];
      entities.push(index.entity);
      entitiesByAction.set(action, entities);
    }

    const candidateEntities = this.uniqueEntities([...entitiesByAction.values()].flat());
    if (candidateEntities.length === 0) return inherited;

    const actorIndexes = await this.findActorIndexesByEntities(
      subject,
      candidateEntities,
    );
    const actorEntities = new Set(actorIndexes.map(index => index.entity));
    for (const [action, entities] of entitiesByAction) {
      if (entities.some(entity => actorEntities.has(entity))) {
        inherited.add(action);
      }
    }
    return inherited;
  }

  private findActorIndexesByEntities(subject: string, entities: string[]) {
    return this.findChunkedByEntities(
      entities,
      chunk =>
        ActorIndex.getInstance().findMany({
          subject,
          entity: { $in: chunk },
        }),
      result => result.entity,
    );
  }

  async findIndex(subject: string, action: string, object: string) {
    const objectSubject = `${object}#${action}`;
    const wildcardIndex = await ObjectIndex.getInstance().findOne({
      subject: objectSubject,
      entity: '*',
    });
    if (wildcardIndex) return true;

    const objectIndexes = await ObjectIndex.getInstance().findMany({
      subject: objectSubject,
    });
    if (!objectIndexes.length) return false;

    const candidateEntities = this.uniqueEntities(
      objectIndexes.map(index => index.entity).filter(entity => entity !== '*'),
    );
    if (!candidateEntities.length) return false;

    const matchingActorIndex = await ActorIndex.getInstance().findOne({
      subject: subject,
      entity: { $in: candidateEntities },
    });
    return !!matchingActorIndex;
  }

  async evaluateIndex(subject: string, action: string, object: string) {
    const objectSubject = `${object}#${action}`;
    const wildcardIndex = await ObjectIndex.getInstance().findOne({
      subject: objectSubject,
      entity: '*',
    });
    if (wildcardIndex) {
      return {
        subject: null,
        object: wildcardIndex,
      };
    }

    const objectIndexes = await ObjectIndex.getInstance().findMany({
      subject: objectSubject,
    });
    if (!objectIndexes.length) {
      return {
        subject: null,
        object: null,
      };
    }

    const candidateEntities = this.uniqueEntities(
      objectIndexes.map(index => index.entity).filter(entity => entity !== '*'),
    );
    if (!candidateEntities.length) {
      return {
        subject: null,
        object: null,
      };
    }

    const subjectIndex = await ActorIndex.getInstance().findOne({
      subject: subject,
      entity: { $in: candidateEntities },
    });
    if (!subjectIndex) {
      return {
        subject: null,
        object: null,
      };
    }

    const objectIndex =
      objectIndexes.find(index => index.entity === subjectIndex.entity) ?? null;
    return {
      subject: subjectIndex,
      object: objectIndex,
    };
  }

  /**
   * All unique resource ids the subject may access for action on objectType via the object index graph.
   */
  async findGeneralIndexAllResourceIds(
    subject: string,
    action: string,
    objectType: string,
  ): Promise<string[]> {
    const actorEntities = await this.resolveActorEntities(subject);
    const objectIndexes = await this.findObjectIndexesByEntities(
      {
        subjectType: objectType,
        subjectPermission: action,
      },
      [...actorEntities, '*'],
    );
    return [
      ...new Set(objectIndexes.map(index => this.extractResourceId(index.subject))),
    ].sort();
  }

  async findGeneralIndex(
    subject: string,
    action: string,
    objectType: string,
    skip: number,
    limit: number,
  ) {
    const uniqueResourceIds = await this.findGeneralIndexAllResourceIds(
      subject,
      action,
      objectType,
    );
    return uniqueResourceIds.slice(skip, skip + limit);
  }

  async findGeneralIndexCount(subject: string, action: string, objectType: string) {
    const ids = await this.findGeneralIndexAllResourceIds(subject, action, objectType);
    return ids.length;
  }
}

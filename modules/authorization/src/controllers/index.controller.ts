import { ConduitGrpcSdk, Query } from '@conduitplatform/grpc-sdk';
import {
  ActorIndex,
  ObjectIndex,
  Relationship,
  ResourceDefinition,
} from '../models/index.js';
import {
  computeRelationTuple,
  constructObjectIndex,
  objectIndexKey,
  withObjectIndexKey,
} from '../utils/index.js';
import {
  isGiven,
  mayHideOthers,
  parseRelationTuple,
  readDefinitions,
  splitAt,
} from '../utils/definitions.js';
import { insertObjectIndexRows } from '../utils/objectIndexWrites.js';
import { QueueController } from './queue.controller.js';
import { RuleCache } from './cache.controller.js';
import type { ConduitActiveSchema } from '@conduitplatform/module-tools';

export type RelationOf = { subject: string; relation: string; object: string };

/** All rows are compared with the definitions, and some or all with the stored relations. */
export type CheckIndexData = {
  /** A type that changed: its relations are indexed again. */
  changed?: string;
  /** A type that was deleted: what goes through it is compared with the stored relations. */
  deleted?: string;
  /** Relations whose removal failed: only that is finished, and nothing is compared. */
  removed?: RelationOf[];
  /** Everything is compared with the stored relations. */
  full?: boolean;
  /** Rows stay until what they may stand for is indexed; another check deletes them. */
  keep?: boolean;
  /** That other check: it waits for the index jobs, until this time if they get no fewer. */
  after?: number;
  /** The fewest steps that they had left so far. */
  steps?: number;
  /** Until this time at most, however many they are. */
  latest?: number;
};

/** Set if the last check found every way to the same access stored. */
const COMPLETE_KEY = 'authorization:indexComplete';
/** Counted from the last progress: old access must not stay for ever on a busy system. */
const INDEXING_LIMIT_MS = 10 * 60 * 1000;
/** Counted from the start of the wait, also if there is progress. */
const INDEXING_TOTAL_LIMIT_MS = 6 * 60 * 60 * 1000;
const INDEXING_POLL_MS = 10 * 1000;

export class IndexController {
  private static _instance: IndexController;
  private static readonly ENTITY_CHUNK_SIZE = 250;
  private static readonly PAGE_SIZE = 1000;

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
    const [resourceTuple] = subjectPermissionTuple.split('#');
    const [, resourceId = ''] = resourceTuple.split(':');
    return resourceId;
  }

  private async findObjectIndexesByEntities(
    baseQuery: Record<string, unknown>,
    entities: string[],
  ) {
    const uniqueEntities = this.uniqueEntities(entities);
    if (!uniqueEntities.length) {
      return [];
    }

    if (uniqueEntities.length <= IndexController.ENTITY_CHUNK_SIZE) {
      return ObjectIndex.getInstance().findMany({
        ...baseQuery,
        entity: { $in: uniqueEntities },
      });
    }

    const chunks = this.chunkArray(uniqueEntities, IndexController.ENTITY_CHUNK_SIZE);
    const merged = [];
    const seen = new Set<string>();
    for (const chunk of chunks) {
      const chunkResults = await ObjectIndex.getInstance().findMany({
        ...baseQuery,
        entity: { $in: chunk },
      });
      for (const result of chunkResults) {
        const key = objectIndexKey(result);
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(result);
      }
    }
    return merged;
  }

  static getInstance(grpcSdk?: ConduitGrpcSdk) {
    if (IndexController._instance) return IndexController._instance;
    if (grpcSdk) {
      return (IndexController._instance = new IndexController(grpcSdk));
    }
    throw new Error('No grpcSdk instance provided!');
  }

  /** Has the rows written that a definition gives. `checkRows` removes the others. */
  async reIndexResource(resource: string) {
    ConduitGrpcSdk.Logger.info(
      `Resource ${resource} was modified, scheduling re-indexing`,
    );
    await this.indexRelations({
      $or: [{ subjectType: resource }, { resourceType: resource }],
    });
    await RuleCache.invalidateGlobal(this.grpcSdk);
  }

  private async indexRelations(
    query: Record<string, unknown>,
    inBackground = false,
    onSubject?: (subject: string) => void,
  ) {
    for await (const relations of this.pages(
      Relationship.getInstance(),
      query,
      '_id subject relation resource',
    )) {
      await QueueController.getInstance().addRelationIndexJob(
        relations.map(r => ({
          subject: r.subject,
          relation: r.relation,
          object: r.resource,
        })),
        inBackground,
      );
      if (onSubject) relations.forEach(r => onSubject(r.subject));
    }
  }

  private async *pages<T extends { _id: string }>(
    model: Pick<ConduitActiveSchema<T>, 'findMany'>,
    query: Record<string, unknown>,
    select: string,
  ) {
    let lastId: string | undefined;
    for (;;) {
      const page = await model.findMany(
        { ...query, ...(lastId ? { _id: { $gt: lastId } } : {}) } as Query<T>,
        select,
        undefined,
        IndexController.PAGE_SIZE,
        { _id: 1 },
      );
      if (page.length) yield page;
      if (page.length < IndexController.PAGE_SIZE) return;
      lastId = page[page.length - 1]._id;
    }
  }

  /** Runs as a job, so that it is finished after a restart. Can be repeated. */
  async checkIndex(data: CheckIndexData) {
    const { changed, deleted, removed, full, keep, after, steps } = data;
    if (removed) return this.finishRemoval(removed);
    const queue = QueueController.getInstance();
    const latest = data.latest ?? Date.now() + INDEXING_TOTAL_LIMIT_MS;
    const checkAgain = (after: number, steps?: number) =>
      queue.addCheckJob({ full, after, steps, latest }, { delay: INDEXING_POLL_MS });
    const left = after ? await queue.indexingSteps() : 0;
    if (after && left) {
      const fewer = left < (steps ?? Infinity);
      const until = Math.min(fewer ? Date.now() + INDEXING_LIMIT_MS : after, latest);
      if (Date.now() < until) return void (await checkAgain(until, fewer ? left : steps));
    }
    if (deleted || full) {
      await this.checkActors(deleted);
      const kept = await this.checkRows(deleted ?? true, keep);
      if (kept) await checkAgain(Date.now() + INDEXING_LIMIT_MS);
    } else if (!(await queue.hasWaitingCheck())) {
      // the last one that waits does it for all
      await this.checkRows();
    }
    if (changed) await this.reIndexResource(changed);
    await RuleCache.invalidateGlobal(this.grpcSdk);
  }

  private async finishRemoval(relations: RelationOf[]) {
    for (const { subject, relation, object } of relations) {
      if (await this.isStored(subject, relation, object)) {
        // Not deleted, or created again: a part of its rows can be gone.
        const computedTuple = computeRelationTuple(subject, relation, object);
        await this.indexRelations({ computedTuple });
      } else {
        await this.removeRelation(subject, relation, object);
      }
    }
    await RuleCache.invalidateGlobal(this.grpcSdk);
  }

  /**
   * Reads every ObjectIndex row and deletes those that must not be there. `relationsOf`
   * names the type whose relations, or with `true` that all relations have to be stored.
   * With `keep`, they stay; returns whether there are any.
   */
  async checkRows(relationsOf?: string | true, keep = false) {
    const isCompared = (tuple: string) => {
      if (!relationsOf || relationsOf === true) return !!relationsOf;
      const relation = parseRelationTuple(tuple);
      if (!relation) return true;
      return [relation.subject, relation.object].some(resource =>
        resource.startsWith(`${relationsOf}:`),
      );
    };
    // Unless it is sure, others are indexed first, which can be a job for each resource.
    const isComplete = (await this.grpcSdk.state!.getKey(COMPLETE_KEY)) === 'true';
    const indexed = isComplete && !keep ? undefined : new Set<string>();
    const definitions = await readDefinitions();
    let [kept, mayHide] = [false, false];
    for await (const rows of this.pages(
      ObjectIndex.getInstance(),
      {},
      '_id subject entity entityPermission relation inheritanceTree',
    )) {
      mayHide ||= rows.some(row => mayHideOthers(row, definitions));
      if (await this.removeInvalidRows(rows, isCompared, indexed, keep)) kept = true;
    }
    await this.grpcSdk.state!.setKey(COMPLETE_KEY, String(!mayHide));
    return kept;
  }

  /**
   * Deletes those of the rows that the definitions do not give, or whose relations are not
   * stored. Definitions and relations are changed first and rows are checked afterwards,
   * and a job checks the rows it wrote: whichever comes last deletes what must not stay.
   *
   * With `indexed`, the resources that were indexed already, the others that the rows
   * belong to are indexed again, and all above them: earlier versions did not store every
   * way to the same access. It is queued before the deletion, so that nothing is lost if
   * this stops. With `keep`, the rows are not deleted yet. Returns whether they stay.
   */
  async removeInvalidRows<T extends Partial<ObjectIndex>>(
    rows: T[],
    isCompared: (tuple: string) => boolean = () => true,
    indexed?: Set<string>,
    keep = false,
  ) {
    const invalid = await this.invalidOf(rows, isCompared);
    if (!invalid.length) return false;
    if (indexed) {
      const definitions = await readDefinitions();
      let resources = this.resourcesOf(invalid);
      while ((resources = resources.filter(id => !indexed.has(id))).length) {
        resources.forEach(id => indexed.add(id));
        const above = new Set<string>();
        await this.indexResources(resources, true, subject => {
          const definition = definitions.get(subject.split(':')[0]);
          if (Object.keys(definition?.relations ?? {}).length) above.add(subject);
        });
        resources = [...above];
      }
    }
    if (keep) return true;
    await ObjectIndex.getInstance().deleteMany(
      invalid[0]._id
        ? { _id: { $in: invalid.map(row => row._id!) } }
        : { key: { $in: invalid.map(row => row.key!) } },
    );
    // Given again in the meantime: the job for that may have found them still in place.
    const still = new Set(await this.invalidOf(invalid, isCompared));
    await this.indexResources(this.resourcesOf(invalid.filter(row => !still.has(row))));
    return false;
  }

  private async invalidOf<T extends Partial<ObjectIndex>>(
    rows: T[],
    isCompared: (tuple: string) => boolean,
  ) {
    const definitions = await readDefinitions();
    const given = new Set(rows.filter(row => isGiven(row, definitions)));
    const tuplesOf = (row: T) => (row.inheritanceTree ?? []).filter(isCompared);
    const isStored = await this.storedRelations([...given].flatMap(tuplesOf));
    return rows.filter(row => !given.has(row) || !tuplesOf(row).every(isStored));
  }

  /** Tells which of the relations are stored. */
  private async storedRelations(tuples: string[]) {
    const stored = new Set<string>();
    for (const chunk of this.chunkArray(
      [...new Set(tuples)],
      IndexController.PAGE_SIZE,
    )) {
      const found = await Relationship.getInstance().findMany(
        { computedTuple: { $in: chunk } },
        'computedTuple',
      );
      found.forEach(relation => stored.add(relation.computedTuple));
    }
    return (tuple: string) => stored.has(tuple);
  }

  /** The resources that the rows are for, and those on the way there. */
  private resourcesOf(rows: Partial<ObjectIndex>[]) {
    return this.uniqueEntities(
      rows.flatMap(row => [
        splitAt(row.subject!)[0],
        ...(row.inheritanceTree ?? []).flatMap(
          tuple => parseRelationTuple(tuple)?.object ?? [],
        ),
      ]),
    );
  }

  /** Indexes every relation to the resources. */
  private async indexResources(
    resources: string[],
    inBackground = false,
    onSubject?: (subject: string) => void,
  ) {
    for (const chunk of this.chunkArray(resources, IndexController.ENTITY_CHUNK_SIZE)) {
      await this.indexRelations({ resource: { $in: chunk } }, inBackground, onSubject);
    }
  }

  /** Deletes the ActorIndex rows, of one type or all, whose relations are not stored. */
  async checkActors(type?: string) {
    const tupleOf = (row: ActorIndex) => {
      const [object, relation] = splitAt(row.entity);
      return computeRelationTuple(row.subject, relation, object);
    };
    for await (const rows of this.pages(
      ActorIndex.getInstance(),
      type ? { $or: [{ subjectType: type }, { entityType: type }] } : {},
      '_id subject entity',
    )) {
      const isStored = await this.storedRelations(rows.map(tupleOf));
      const gone = rows.filter(row => !isStored(tupleOf(row)));
      if (!gone.length) continue;
      await ActorIndex.getInstance().deleteMany({
        _id: { $in: gone.map(row => row._id) },
      });
      await this.indexRelations({ computedTuple: { $in: gone.map(tupleOf) } });
    }
  }

  async createOrUpdateObject(subject: string, entity: string) {
    const index = await ObjectIndex.getInstance().findOne({ subject, entity });
    if (!index) {
      // A concurrent grant may insert the same row first; the unique key skips it.
      await insertObjectIndexRows([
        withObjectIndexKey({
          subject,
          subjectType: subject.split(':')[0],
          subjectId: subject.split(':')[1].split('#')[0],
          subjectPermission: subject.split('#')[1],
          entity,
          entityId: entity === '*' ? '*' : entity.split(':')[1].split('#')[0],
          entityType: entity === '*' ? '*' : entity.split(':')[0],
          relation: entity === '*' ? '*' : entity.split('#')[1],
        }),
      ]);
    }
  }

  async constructRelationIndex(
    subject: string,
    relation: string,
    object: string,
    inBackground = false,
  ) {
    const objectDefinition = await ResourceDefinition.getInstance().findOne({
      name: object.split(':')[0],
    });

    // relations can only be created between actors and resources
    // object indexes represent relations between actors and permissions on resources
    // construct actor index
    const found = await ActorIndex.getInstance().findOne({
      subject: subject,
      entity: `${object}#${relation}`,
    });
    if (!found) {
      await ActorIndex.getInstance().create({
        subject: subject,
        subjectId: subject.split(':')[1],
        subjectType: subject.split(':')[0],
        entity: `${object}#${relation}`,
        entityId: object.split(':')[1],
        entityType: object.split(':')[0],
        relation: relation,
      });
    }
    const rolesOf = objectDefinition?.permissions ?? {};
    const permissions = Object.keys(rolesOf);
    const relatedPermissions: { [key: string]: string[] } = {};
    const obj = [];
    for (const permission of permissions) {
      const roles = rolesOf[permission];
      for (const role of roles) {
        if (role.indexOf('->') === -1) {
          obj.push(constructObjectIndex(object, permission, role, object, []));
        } else if (role !== '*') {
          const [relatedSubject, action] = role.split('->');
          if (relation !== relatedSubject) continue;
          if (!relatedPermissions[action]) {
            relatedPermissions[action] = [permission];
          } else if (!relatedPermissions[action].includes(permission)) {
            relatedPermissions[action].push(permission);
          }
        }
      }
    }

    // By key: a row for the same access that is inherited can go without this one.
    const rows = obj.map(withObjectIndexKey);
    const stored = new Set(
      (
        await ObjectIndex.getInstance().findMany(
          { key: { $in: rows.map(row => row.key) } },
          'key',
        )
      ).map(row => row.key),
    );
    await insertObjectIndexRows(rows.filter(row => !stored.has(row.key)));
    // The definition may have been changed, or the relation deleted, since it was read.
    await this.removeInvalidRows(rows);
    if (!(await this.isStored(subject, relation, object))) {
      await this.removeRelation(subject, relation, object, false);
      return;
    }
    const achievedPermissions = [...new Set(obj.map(i => i.subjectPermission!))];
    await QueueController.getInstance().addPossibleConnectionJob(
      object,
      subject,
      relation,
      relatedPermissions,
      achievedPermissions,
      inBackground,
    );
  }

  async isStored(subject: string, relation: string, object: string) {
    const tuple = computeRelationTuple(subject, relation, object);
    return (await this.storedRelations([tuple]))(tuple);
  }

  /**
   * Deletes the indexes of a relation that is no longer stored. A job that wrote no
   * inherited rows leaves them out: to find them, SQL databases read the whole table.
   */
  async removeRelation(
    subject: string,
    relation: string,
    object: string,
    inherited = true,
  ) {
    // delete applicable actor indexes
    await ActorIndex.getInstance().deleteMany({
      subject: subject,
      entity: `${object}#${relation}`,
    });
    // delete object indexes that were created due to this relation
    if (inherited) {
      await ObjectIndex.getInstance().deleteMany({
        inheritanceTree: `${subject}#${relation}@${object}`,
      });
    }
    // When no edges of this type remain on the object, drop base ObjectIndex rows for this entity
    const remaining = await Relationship.getInstance().countDocuments({
      resource: object,
      relation,
    });
    if (remaining === 0) {
      await ObjectIndex.getInstance().deleteMany({
        entity: `${object}#${relation}`,
        $or: [{ inheritanceTree: [] }, { inheritanceTree: { $exists: false } }],
      });
    }
    // Created again in the meantime, or another one that needs the base rows: its new rows
    // may be among the deleted ones.
    const tuple = computeRelationTuple(subject, relation, object);
    await this.indexRelations({ computedTuple: tuple });
    if (remaining === 0) {
      const [other] = await Relationship.getInstance().findMany(
        { resource: object, relation },
        'computedTuple',
        undefined,
        1,
      );
      if (other) await this.indexRelations({ computedTuple: other.computedTuple });
    }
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

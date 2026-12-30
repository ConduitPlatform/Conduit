import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import {
  assertUnambiguous,
  checkRelation,
  computeRelationTuple,
  relationColumns,
  typeOf,
} from '../utils/index.js';
import { inTime, LIMIT_MS } from '../utils/inTime.js';
import { Relation } from '../utils/relationPaths.js';
import { ActorIndex, Relationship, ResourceDefinition } from '../models/index.js';
import { IndexController } from './index.controller.js';
import { QueueController } from './queue.controller.js';
import { RuleCache } from './cache.controller.js';

const relationOf = ({ subject, relation, resource }: Relationship): Relation => ({
  subject,
  relation,
  object: resource,
});

/** So many relations are deleted at once, if not many rows are inherited through them. */
const REMOVAL_CHUNK_SIZE = 100;

export class RelationsController {
  private static _instance: RelationsController;

  private constructor(private readonly grpcSdk: ConduitGrpcSdk) {}

  static getInstance(grpcSdk?: ConduitGrpcSdk) {
    if (RelationsController._instance) return RelationsController._instance;
    if (grpcSdk) {
      return (RelationsController._instance = new RelationsController(grpcSdk));
    }
    throw new Error('No grpcSdk instance provided!');
  }

  async createRelation(subject: string, relation: string, object: string) {
    checkRelation(subject, relation, object);
    const existing = await this.findStored(subject, relation, object);
    if (existing) {
      // An earlier call may have stored the relation and failed before indexing it.
      if ((await this.withoutIndex([existing])).length) {
        await this.indexNow(relationOf(existing), async () => existing);
      }
      return existing;
    }
    assertUnambiguous(computeRelationTuple(subject, relation, object));

    const subjectResource = await ResourceDefinition.getInstance().findOne({
      name: typeOf(subject),
    });
    if (!subjectResource)
      throw new ModuleError({
        ...errors.RESOURCE_DEFINITION_NOT_FOUND,
        message: 'Subject resource definition not found',
      });
    await ResourceDefinition.getInstance()
      .findOne({ name: typeOf(object) })
      .then(resourceDefinition => {
        if (!resourceDefinition) {
          throw new ModuleError({
            ...errors.RESOURCE_DEFINITION_NOT_FOUND,
            message: 'Object resource definition not found',
          });
        }
        if (
          !resourceDefinition.relations ||
          !resourceDefinition.relations[relation] ||
          resourceDefinition.relations[relation].length === 0
        ) {
          throw new ModuleError(errors.RELATION_NOT_ALLOWED);
        }
        if (resourceDefinition.relations[relation].indexOf('*') !== -1) return;
        if (resourceDefinition.relations[relation].indexOf(typeOf(subject)) === -1) {
          throw new ModuleError(errors.RELATION_NOT_ALLOWED);
        }
      });

    const relationResource = await this.indexNow({ subject, relation, object }, () =>
      Relationship.getInstance().create({
        subject: subject,
        relation: relation,
        resource: object,
        ...relationColumns(subject, object),
        computedTuple: computeRelationTuple(subject, relation, object),
      }),
    );
    this.grpcSdk.bus?.publish(
      'authorization:create:relation',
      JSON.stringify(relationResource),
    );
    await this.forgetDecisions(subject);
    return relationResource;
  }

  /** Decisions are cached for a minute at most, so a call does not fail without Redis. */
  private async forgetDecisions(subject: string) {
    await inTime(RuleCache.invalidateSubject(this.grpcSdk, subject)).catch(e =>
      ConduitGrpcSdk.Logger.warn(`Decisions about ${subject} stay cached: ${e}`),
    );
  }

  private findStored(subject: string, relation: string, object: string) {
    return Relationship.getInstance().findOne(
      { computedTuple: computeRelationTuple(subject, relation, object) },
      { readPreference: 'primary' },
    );
  }

  /** Those of the stored relations, all of one subject, that are not indexed. */
  private async withoutIndex(relations: Relationship[]) {
    const entityOf = ({ resource, relation }: Relationship) => `${resource}#${relation}`;
    const indexed = await ActorIndex.getInstance().findMany(
      { subject: relations[0].subject, entity: { $in: relations.map(entityOf) } },
      { select: 'entity', readPreference: 'primary' },
    );
    const entities = new Set(indexed.map(({ entity }) => entity));
    return relations.filter(relation => !entities.has(entityOf(relation)));
  }

  /**
   * Stores relations with an index job behind each, which the caller has to run or cancel.
   * If the caller stops before that, or gets no answer, the jobs index what is stored.
   * Without the jobs nothing is stored: a call that waits for Redis could otherwise store a
   * relation after another one has removed it.
   */
  private async storeBeforeJobs<T>(relations: Relation[], store: () => Promise<T>) {
    const queue = QueueController.getInstance(this.grpcSdk);
    const jobs = await inTime(
      queue.addFallbackJobs(relations.map(relation => ({ relation }))),
      // adding thousands of them takes a while of its own
      LIMIT_MS + relations.length,
    );
    try {
      return { stored: await store(), jobs };
    } catch (e) {
      const tuples = relations.map(r =>
        computeRelationTuple(r.subject, r.relation, r.object),
      );
      // The jobs stay, as the relations may also be stored a moment later. Those that are
      // there already need not wait for them.
      await Relationship.getInstance()
        .findMany({ computedTuple: { $in: tuples } }, { readPreference: 'primary' })
        .then(found =>
          found.length ? queue.addRelationIndexJob(found.map(relationOf)) : undefined,
        )
        .catch(() => {});
      throw e;
    }
  }

  /**
   * Stores and indexes a relation. Once it is stored the call succeeds: what fails after
   * that is left to the job.
   */
  private async indexNow(
    { subject, relation, object }: Relation,
    store: () => Promise<Relationship>,
  ) {
    const { stored, jobs } = await this.storeBeforeJobs(
      [{ subject, relation, object }],
      store,
    );
    await IndexController.getInstance()
      .constructRelationIndex(subject, relation, object)
      .then(jobs.cancel, e => {
        const tuple = computeRelationTuple(subject, relation, object);
        ConduitGrpcSdk.Logger.warn(`The index of ${tuple} is left to a job: ${e}`);
        return jobs.run();
      });
    return stored;
  }

  private async checkRelations(subject: string, relation: string, resources: string[]) {
    for (const resource of resources) {
      checkRelation(subject, relation, resource);
    }
    const computedTuples = resources.map(r => computeRelationTuple(subject, relation, r));
    const relationResources = await Relationship.getInstance().findMany(
      { computedTuple: { $in: computedTuples } },
      { readPreference: 'primary' },
    );
    if (relationResources.length) {
      // as in `createRelation`
      const missing = await this.withoutIndex(relationResources);
      if (missing.length) {
        await QueueController.getInstance(this.grpcSdk).addRelationIndexJob(
          missing.map(relationOf),
        );
      }
      throw new ModuleError(errors.RELATIONS_ALREADY_EXIST);
    }
    computedTuples.forEach(assertUnambiguous);
    const subjectResource = await ResourceDefinition.getInstance().findOne({
      name: typeOf(subject),
    });
    if (!subjectResource)
      throw new ModuleError({
        ...errors.RESOURCE_DEFINITION_NOT_FOUND,
        message: 'Subject resource definition not found',
      });
    const definitions = await ResourceDefinition.getInstance().findMany({
      name: { $in: resources.map(typeOf) },
    });
    for (const resource of resources) {
      const resourceDefinition = definitions.find(d => d.name === typeOf(resource));
      if (!resourceDefinition) {
        throw new ModuleError({
          ...errors.RESOURCE_DEFINITION_NOT_FOUND,
          message: 'Object resource definition not found',
        });
      }
      if (
        !resourceDefinition.relations ||
        !resourceDefinition.relations[relation] ||
        resourceDefinition.relations[relation].length === 0
      ) {
        throw new ModuleError(errors.RELATION_NOT_ALLOWED);
      }
      if (resourceDefinition.relations[relation].indexOf('*') !== -1) continue;
      if (resourceDefinition.relations[relation].indexOf(typeOf(subject)) === -1) {
        throw new ModuleError(errors.RELATION_NOT_ALLOWED);
      }
    }
  }

  async createRelations(subject: string, relation: string, resources: string[]) {
    await this.checkRelations(subject, relation, resources);
    if (!resources.length) throw new ModuleError(errors.RELATIONS_REQUIRED);
    const relations = resources.map(r => {
      return {
        subject,
        relation,
        resource: r,
        ...relationColumns(subject, r),
        computedTuple: computeRelationTuple(subject, relation, r),
      };
    });
    const { stored: relationDocs, jobs } = await this.storeBeforeJobs(
      resources.map(object => ({ subject, relation, object })),
      () => Relationship.getInstance().createMany(relations),
    );
    await jobs.run();
    relationDocs.forEach(rel => {
      this.grpcSdk.bus?.publish('authorization:create:relation', JSON.stringify(rel));
    });
    // Rule cache is invalidated in constructRelationIndex worker after indexes are built
    return relationDocs;
  }

  async deleteRelation(subject: string, relation: string, object: string) {
    checkRelation(subject, relation, object);
    const relationResource = await this.findStored(subject, relation, object);
    if (!relationResource) {
      // An earlier call may have deleted the relation and failed before cleaning up. If it
      // is created again just now, this can delete its rows, so a job is needed here too.
      const jobs = await this.prepareRemoval([{ subject, relation, object }]);
      await IndexController.getInstance().settleRemoval([{ subject, relation, object }]);
      await jobs?.cancel();
      await this.forgetDecisions(subject);
      throw new ModuleError(errors.RELATION_NOT_FOUND);
    }
    await this.removeStoredRelations([relationResource]);
  }

  /**
   * Deletes the relations of a subject, on a resource, or between the two. A side that is
   * left out (gRPC sends an empty string) is not part of the filter; one is required.
   */
  async deleteAllRelations(sides: { subject?: string; resource?: string }) {
    const { subject, resource } = sides;
    if (!subject && !resource) {
      throw new ModuleError({
        ...errors.SEARCH_FILTER_REQUIRED,
        message: 'Subject or resource must be provided',
      });
    }
    const relationResources = await Relationship.getInstance().findMany(
      { ...(subject ? { subject } : {}), ...(resource ? { resource } : {}) },
      { readPreference: 'primary' },
    );
    if (relationResources.length === 0)
      throw new ModuleError(errors.RELATION_NOT_FOUND, 'No relations found');
    await this.removeInChunks(relationResources, REMOVAL_CHUNK_SIZE);
  }

  /**
   * One transaction deletes all rows of a chunk, and an SQL database gives them to the
   * Database module first: those of a hundred large folders can be more than it can hold.
   */
  private async removeInChunks(stored: Relationship[], size: number) {
    for (let i = 0; i < stored.length; i += size) {
      const chunk = stored.slice(i, i + size);
      if (
        chunk.length > 1 &&
        (await IndexController.getInstance().hasManyRows(chunk.map(relationOf)))
      ) {
        await this.removeInChunks(chunk, Math.ceil(chunk.length / 10));
      } else {
        await this.removeStoredRelations(chunk);
      }
    }
  }

  /**
   * The job that cleans up after a removal. Access has to go also while Redis is away, so
   * without the job the call does all of it by itself.
   */
  private prepareRemoval(relations: Relation[]) {
    const queue = QueueController.getInstance(this.grpcSdk);
    return inTime(queue.addFallbackJobs(relations.map(relation => ({ relation })))).catch(
      e => {
        ConduitGrpcSdk.Logger.warn(`A relation is removed without a job behind it: ${e}`);
      },
    );
  }

  /**
   * Relations go together with their indexes, and after them where the database has no
   * transactions: after a failure the next call finds every relation that is not done.
   * The fallback jobs are there when the relations are gone and this call does not get to
   * clean up after the jobs that were indexing them. They run in any case, for what one of
   * them, or a call to the database that got no answer, still writes after this.
   */
  private async removeStoredRelations(stored: Relationship[]) {
    const relations = stored.map(relationOf);
    const indexController = IndexController.getInstance();
    const jobs = await this.prepareRemoval(relations);
    const emptied = await this.grpcSdk.database!.withOptionalTransaction(
      async db => {
        const entities = await indexController.removeRelations(relations, db);
        await Relationship.getInstance().deleteMany(
          { _id: { $in: stored.map(({ _id }) => _id) } },
          { transaction: db },
        );
        return entities;
      },
      // removing many related relations at once makes them conflict again and again
      { retries: 7 },
    );
    await indexController.settleRemoval(relations, emptied).catch(e => {
      if (!jobs) throw e;
      return jobs.run();
    });
    for (const subject of new Set(relations.map(relation => relation.subject))) {
      await this.forgetDecisions(subject);
    }
  }

  async deleteRelationById(id: string) {
    const relationResource = await Relationship.getInstance().findOne(
      { _id: id },
      { readPreference: 'primary' },
    );
    if (!relationResource) throw new ModuleError(errors.RELATION_NOT_FOUND);
    await this.removeStoredRelations([relationResource]);
  }

  async removeResource(name: string) {
    // delete all relations that could be associated with resource
    await Relationship.getInstance().deleteMany({
      $or: [
        {
          subjectType: name,
        },
        { resourceType: name },
      ],
    });
  }

  async getRelation(subject: string, relation: string, object: string) {
    checkRelation(subject, relation, object);
    return await Relationship.getInstance().findOne({
      computedTuple: computeRelationTuple(subject, relation, object),
    });
  }

  async findRelations(
    searchQuery: {
      subject?: string;
      relation?: string;
      resource?: string;
      resourceType?: string;
      subjectType?: string;
    },
    skip?: number,
    limit?: number,
  ) {
    const query: {
      subject?: string;
      subjectType?: string;
      relation?: string;
      resource?: string | { $regex: string; $options: string };
      resourceType?: string;
    } = {};
    if (searchQuery.subject) {
      query['subject'] = searchQuery.subject;
    } else if (searchQuery.subjectType) {
      query['subjectType'] = searchQuery.subjectType;
    }
    if (searchQuery.relation) {
      query['relation'] = searchQuery.relation;
    }
    if (searchQuery.resource) {
      query['resource'] = searchQuery.resource;
    } else if (searchQuery.resourceType) {
      query['resourceType'] = searchQuery.resourceType;
    }
    return Promise.all([
      // a stable order, so callers that page with skip/limit neither miss nor repeat rows
      // (SQL gives no order without ORDER BY)
      Relationship.getInstance().findMany(query, { skip, limit, sort: { _id: 1 } }),
      Relationship.getInstance().countDocuments(query),
    ]);
  }
}

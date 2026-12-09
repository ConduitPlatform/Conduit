import { ConduitGrpcSdk, DatabaseOperations } from '@conduitplatform/grpc-sdk';
import {
  ActorIndex,
  ObjectIndex,
  Relationship,
  ResourceDefinition,
} from '../models/index.js';
import { constructObjectIndex, escapeRegex } from '../utils/index.js';
import { QueueController } from './queue.controller.js';

export class IndexController {
  private static _instance: IndexController;
  private static readonly ENTITY_CHUNK_SIZE = 250;
  private static readonly REINDEX_PAGE_SIZE = 1000;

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

  async reIndexResource(resource: string) {
    ConduitGrpcSdk.Logger.info(
      `Resource ${resource} was modified, scheduling re-indexing`,
    );
    await ActorIndex.getInstance().deleteMany({
      $or: [
        {
          subjectType: resource,
        },
        { entityType: resource },
      ],
    });
    await ObjectIndex.getInstance().deleteMany({
      $or: [
        {
          subjectType: resource,
        },
        { entityType: resource },
      ],
    });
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

  async createOrUpdateObject(subject: string, entity: string) {
    const index = await ObjectIndex.getInstance().findOne({ subject, entity });
    if (!index) {
      await ObjectIndex.getInstance().create({
        subject,
        subjectType: subject.split(':')[0],
        subjectId: subject.split(':')[1].split('#')[0],
        subjectPermission: subject.split('#')[1],
        entity,
        entityId: entity === '*' ? '*' : entity.split(':')[1].split('#')[0],
        entityType: entity === '*' ? '*' : entity.split(':')[0],
        relation: entity === '*' ? '*' : entity.split('#')[1],
      });
    }
  }

  async constructRelationIndex(subject: string, relation: string, object: string) {
    const objectDefinition = (await ResourceDefinition.getInstance().findOne({
      name: object.split(':')[0],
    }))!;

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
    if (!objectDefinition.permissions) return;
    const permissions = Object.keys(objectDefinition.permissions);
    const relatedPermissions: { [key: string]: string[] } = {};
    const obj = [];
    for (const permission of permissions) {
      const roles = objectDefinition.permissions[permission];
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

    const indexes = await ObjectIndex.getInstance().findMany(
      {
        $and: [
          { subject: { $in: obj.map(i => i.subject) } },
          { entity: { $in: obj.map(i => i.entity) } },
        ],
      },
      { readPreference: 'primary' },
    );
    const toCreate = obj.filter(
      i => !indexes.find(j => j.subject === i.subject && j.entity === i.entity),
    );
    await ObjectIndex.getInstance().createMany(toCreate);
    const achievedPermissions = [...new Set(obj.map(i => i.subjectPermission!))];
    await QueueController.getInstance().addPossibleConnectionJob(
      object,
      subject,
      relation,
      relatedPermissions,
      achievedPermissions,
    );
  }

  async removeRelation(
    subject: string,
    relation: string,
    object: string,
    db?: DatabaseOperations,
  ) {
    // delete applicable actor indexes
    await ActorIndex.getInstance().deleteMany(
      {
        subject: subject,
        entity: `${object}#${relation}`,
      },
      { transaction: db },
    );
    // delete object indexes that were created due to this relation
    await ObjectIndex.getInstance().deleteMany(
      {
        inheritanceTree: `${subject}#${relation}@${object}`,
      },
      { transaction: db },
    );
    // When no edges of this type remain on the object, drop base ObjectIndex rows for this entity
    const remaining = await Relationship.getInstance().countDocuments(
      {
        resource: object,
        relation,
      },
      { transaction: db },
    );
    if (remaining === 0) {
      await ObjectIndex.getInstance().deleteMany(
        {
          entity: `${object}#${relation}`,
          $or: [{ inheritanceTree: [] }, { inheritanceTree: { $exists: false } }],
        },
        { transaction: db },
      );
    }
  }

  async removeResource(resourceName: string) {
    const escapedResourceName = escapeRegex(resourceName);
    const query = {
      $or: [
        {
          subjectType: resourceName,
        },
        { entityType: resourceName },
      ],
    };
    await ActorIndex.getInstance().deleteMany(query);
    await ObjectIndex.getInstance().deleteMany(query);
    // delete object indexes that were created due to this relation
    await ObjectIndex.getInstance().deleteMany({
      $or: [
        {
          inheritanceTree: {
            $regex: `^${escapedResourceName}:`,
          },
        },
        {
          inheritanceTree: {
            $regex: `@${escapedResourceName}:`,
          },
        },
      ],
    });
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

import { ConduitGrpcSdk, hasConduitCode } from '@conduitplatform/grpc-sdk';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import { ResourceDefinition } from '../models/index.js';
import { assertPermissionAction } from '../utils/index.js';
import { inTime } from '../utils/inTime.js';
import { Definitions } from '../utils/relationPaths.js';
import { RuleCache } from './cache.controller.js';
import { IndexController } from './index.controller.js';
import { QueueController } from './queue.controller.js';
import { RelationsController } from './relations.controller.js';
import { cloneDeep, isEqual, isMatchWith, isNil } from 'lodash-es';

export class ResourceController {
  private static _instance: ResourceController;

  private constructor(
    private readonly grpcSdk: ConduitGrpcSdk,
    private readonly indexController = IndexController.getInstance(grpcSdk),
    private readonly relationsController = RelationsController.getInstance(grpcSdk),
  ) {}

  static getInstance(grpcSdk?: ConduitGrpcSdk) {
    if (ResourceController._instance) return ResourceController._instance;
    if (grpcSdk) {
      return (ResourceController._instance = new ResourceController(grpcSdk));
    }
    throw new Error('No grpcSdk instance provided!');
  }

  //todo check permission and relation content
  async createResource(
    resource: any,
  ): ReturnType<ResourceController['updateResourceDefinition']> {
    const resourceDefinition = await ResourceDefinition.getInstance().findOne({
      name: resource.name,
    });
    if (resourceDefinition) {
      return await this.updateResourceDefinition({ name: resource.name }, resource);
    }
    await this.validateResourceRelations(resource.relations, resource.name);
    await this.validateResourcePermissions(resource);
    const definition = { ...resource, version: resource.version ?? 0 };
    const res = await this.storeDefinition(
      definition,
      () => ResourceDefinition.getInstance().create(definition),
      false,
    );
    await RuleCache.invalidateGlobal(this.grpcSdk);
    this.grpcSdk.bus?.publish('authorization:create:resource', JSON.stringify(res));
    return { resourceDefinition: res, status: 'processed' };
  }

  /**
   * Stores a definition, unless `store` finds a newer one and returns null. Then it has the
   * type indexed again and, if there was a definition before, what that one gave removed.
   * In this order, as a job that starts in between would index the old one. Nobody waits for
   * the removal, which reads every row, and it does not wait for Redis. The fallback job does
   * all of it if a part fails, or if this instance stops: a repeated call finds the new
   * version stored and does nothing.
   */
  private async storeDefinition<T extends ResourceDefinition | null>(
    { name, version }: Pick<ResourceDefinition, 'name' | 'version'>,
    store: () => Promise<T>,
    replaces: boolean,
  ): Promise<T> {
    const queue = QueueController.getInstance(this.grpcSdk);
    const versions = await Definitions.versions();
    const jobs = await queue.addFallbackJobs([{ versions, resource: name }]);
    let stored: T;
    try {
      stored = await store();
    } catch (e) {
      // It may also be stored a moment later. The job stays, to find that out.
      await ResourceDefinition.getInstance()
        .findOne({ name }, { readPreference: 'primary' })
        .then(current => (current?.version === version ? jobs.run() : undefined))
        .catch(() => {});
      throw e;
    }
    if (!stored) {
      await jobs.cancel();
      return stored;
    }
    const removed = replaces ? this.indexController.checkRows() : undefined;
    const added = this.indexController.reIndexResource(name);
    // Not before both have ended: the job restores what a deletion has taken too much.
    void Promise.allSettled([removed, added])
      .then(() => Promise.all([removed, added]))
      .then(() => (replaces ? queue.addRowCheck('later') : undefined))
      .then(jobs.cancel, e => {
        ConduitGrpcSdk.Logger.warn(`The index of ${name} is left to a job: ${e}`);
        return jobs.run();
      });
    await added.catch(() => {});
    return stored;
  }

  async validateResourceRelations(
    relations: { [key: string]: string[] },
    resourceName: string,
  ) {
    const relationResources = [];
    let hasWildcard = false;
    for (const relation of Object.keys(relations)) {
      for (const resource of relations[relation]) {
        if (resource.indexOf('*') !== -1) hasWildcard = true;
        if (
          resourceName === resource ||
          relationResources.indexOf(resource) !== -1 ||
          resourceName === '*'
        )
          continue;
        relationResources.push(resource);
      }
    }
    const found = await ResourceDefinition.getInstance().countDocuments({
      name: { $in: relationResources },
    });
    if (hasWildcard) {
      if (found !== relationResources.length - 1)
        throw new ModuleError(errors.RELATED_RESOURCE_NOT_FOUND);
    } else if (found !== relationResources.length)
      throw new ModuleError(errors.RELATED_RESOURCE_NOT_FOUND);
  }

  excludeWildcard(relations: string[]) {
    const newRelations = [];
    for (const relation of relations) {
      if (relation.indexOf('*') === -1) {
        newRelations.push(relation);
      }
    }
    return newRelations;
  }

  async validateResourcePermissions(resource: any) {
    const perms = resource.permissions;
    const relations = resource.relations;
    for (const perm of Object.keys(perms)) {
      if (!perm.includes('->')) {
        assertPermissionAction(perm);
      }
      if (!Array.isArray(perms[perm])) {
        throw new ModuleError(errors.RESOURCE_DEFINITION_MALFORMED);
      }
      if (perm.indexOf('->') !== -1) {
        const relatedTypes = relations?.[perm.split('->')[0]];
        if (!Array.isArray(relatedTypes)) {
          throw new ModuleError({
            ...errors.INHERITED_PERMISSION_NOT_FOUND,
            message: `Permission ${perm} refers to an undeclared relation`,
          });
        }
        const found = await ResourceDefinition.getInstance().findMany({
          name: { $in: this.excludeWildcard(relatedTypes) },
          [`permissions.${perm.split('->')[1]}`]: { $exists: true },
        });
        if (found.length === this.excludeWildcard(relatedTypes).length) continue;
        throw new ModuleError({
          ...errors.INHERITED_PERMISSION_NOT_FOUND,
          message: `Permission ${perm} not found in related resources`,
        });
      }
    }
  }

  attributeCheck(attr: any) {
    return attr && Object.keys(attr).length !== 0;
  }

  async updateResourceDefinition(
    query: { _id: string } | { name: string },
    resource: any,
  ): Promise<{
    resourceDefinition: ResourceDefinition;
    status: 'processed' | 'acknowledged' | 'ignored';
  }> {
    const resourceDefinition = await ResourceDefinition.getInstance().findOne(query, {
      readPreference: 'primary',
    });
    if (!resourceDefinition) throw new ModuleError(errors.RESOURCE_DEFINITION_NOT_FOUND);

    const { name } = resourceDefinition;
    if (isNil(resource.version) || resource.version < resourceDefinition.version) {
      return { resourceDefinition, status: 'ignored' };
    } else if (resource.version === resourceDefinition.version) {
      const dbResource: Partial<ResourceDefinition> = cloneDeep(resourceDefinition);
      delete dbResource._id;
      delete dbResource.createdAt;
      delete dbResource.updatedAt;
      delete (dbResource as any).__v;
      if (!isEqual({ ...resource, name }, dbResource)) {
        throw new ModuleError(errors.RESOURCE_VERSION_CONFLICT);
      }
      return { resourceDefinition, status: 'acknowledged' };
    }
    await this.validateResourcePermissions(resource);
    await this.validateResourceRelations(resource.relations, name);
    delete resource._id;
    delete resource.name;
    const res = await this.storeDefinition(
      { name, version: resource.version },
      () => this.replaceOlder(resourceDefinition._id, resource),
      true,
    );
    // It is compared with the newer one.
    if (!res) return this.updateResourceDefinition(query, resource);
    await RuleCache.invalidateGlobal(this.grpcSdk);
    this.grpcSdk.bus?.publish('authorization:update:resource', JSON.stringify(res));
    return { resourceDefinition: res, status: 'processed' };
  }

  /** Null if the stored version is no longer older: another call was faster. */
  private replaceOlder(
    _id: string,
    definition: { version: number },
  ): Promise<ResourceDefinition | null> {
    return ResourceDefinition.getInstance()
      .updateOne(
        {
          _id,
          $or: [
            { version: { $lt: definition.version } },
            { version: { $exists: false } },
          ],
        },
        definition,
      )
      .catch(e => {
        // what SQL databases answer
        if (hasConduitCode(e, 'DOCUMENT_NOT_FOUND')) return null;
        throw e;
      });
  }

  /**
   * Stores an exported definition whatever its version is, and tells whether there was one.
   * One that is there already costs nothing.
   */
  async importDefinition(definition: ResourceDefinition) {
    const { name } = definition;
    const model = ResourceDefinition.getInstance();
    const current = await model.findOne({ name }, { readPreference: 'primary' });
    if (current && isMatchWith(current, definition, isEqual)) return true;
    await this.storeDefinition(
      definition,
      () => (current ? model.updateOne({ name }, definition) : model.create(definition)),
      !!current,
    );
    await RuleCache.invalidateGlobal(this.grpcSdk);
    return !!current;
  }

  async deleteResource(name: string) {
    const resourceDefinition = await ResourceDefinition.getInstance().findOne({ name });
    if (!resourceDefinition) throw new ModuleError(errors.RESOURCE_DEFINITION_NOT_FOUND);
    const queue = QueueController.getInstance(this.grpcSdk);
    const work = {
      versions: await Definitions.versions(),
      resource: name,
      deleted: true,
    };
    // It runs in any case, for relations that are just being created. Access has to go also
    // while Redis is away, so the type is deleted without it, too.
    const jobs = await inTime(queue.addFallbackJobs([work])).catch(e => {
      ConduitGrpcSdk.Logger.warn(`${name} is deleted without a job behind it: ${e}`);
    });
    const removeRelations = async () => {
      await this.relationsController.removeResource(name);
      await this.indexController.removeActors(name);
    };
    // Before the definition, so that a call that stopped can be repeated, and after it, as
    // no other relations follow then.
    await removeRelations();
    const deleted = await ResourceDefinition.getInstance().deleteOne({ name });
    try {
      await removeRelations();
      await this.indexController.checkRows({ type: name });
    } catch (e) {
      if (!jobs) throw e;
      ConduitGrpcSdk.Logger.warn(`The index of ${name} is left to a job: ${e}`);
      await queue.addFallbackJobs([work]).then(
        now => now.run(),
        () => {},
      );
    }
    return deleted;
  }

  async findResourceDefinition(name: string) {
    const resourceDefinition = await ResourceDefinition.getInstance().findOne({ name });
    if (!resourceDefinition) throw new ModuleError(errors.RESOURCE_DEFINITION_NOT_FOUND);
    return resourceDefinition;
  }

  async findResourceDefinitionById(id: string) {
    const resourceDefinition = await ResourceDefinition.getInstance().findOne({
      _id: id,
    });
    if (!resourceDefinition) throw new ModuleError(errors.RESOURCE_DEFINITION_NOT_FOUND);
    return resourceDefinition;
  }
}

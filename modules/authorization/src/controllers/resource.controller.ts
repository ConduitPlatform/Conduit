import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ResourceDefinition } from '../models/index.js';
import { IndexController } from './index.controller.js';
import { QueueController } from './queue.controller.js';
import { RuleCache } from './cache.controller.js';
import { RelationsController } from './relations.controller.js';
import { cloneDeep, isEqual, isNil } from 'lodash-es';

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
    const check = await QueueController.getInstance().prepareCheck({
      changed: resource.name,
    });
    const res = await ResourceDefinition.getInstance().create({
      ...resource,
      version: resource.version ?? 0,
    });
    // The relations of a type that was deleted may still be stored. There is nothing to
    // remove, so the check is only needed if this instance stops here.
    await this.indexController.reIndexResource(resource.name);
    await check.cancel();
    this.grpcSdk.bus?.publish('authorization:create:resource', JSON.stringify(res));
    return { resourceDefinition: res, status: 'processed' };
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
        throw new Error('One or more related resources was not found');
    } else if (found !== relationResources.length)
      throw new Error('One or more related resources was not found');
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
      if (!Array.isArray(perms[perm])) {
        throw new Error('Permissions must be an array');
      }
      if (perm.indexOf('->') !== -1) {
        const found = await ResourceDefinition.getInstance().findMany({
          name: { $in: this.excludeWildcard(relations[perm.split('->')[0]]) },
          [`permissions.${perm.split('->')[1]}`]: { $exists: true },
        });
        if (found.length === this.excludeWildcard(relations[perm.split('->')[0]]).length)
          continue;
        throw new Error(`Permission ${perm} not found in related resources`);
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
    const resourceDefinition = await ResourceDefinition.getInstance().findOne(query);
    if (!resourceDefinition) throw new Error('Resource not found');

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
        throw new Error(
          'Resource definition update failed. A divergent definition is already registered with the same version!',
        );
      }
      return { resourceDefinition, status: 'acknowledged' };
    }
    await this.validateResourcePermissions(resource);
    await this.validateResourceRelations(resource.relations, name);
    delete resource._id;
    delete resource.name;
    // The rows are compared with the stored definition, so it comes first. The job is there
    // before it, in case this instance stops, and stays if there is an error: the
    // definition may be stored nevertheless.
    const check = await QueueController.getInstance().prepareCheck({ changed: name });
    const res = (await ResourceDefinition.getInstance().findByIdAndUpdate(
      resourceDefinition._id,
      resource,
    ))!;
    await check.run();
    await RuleCache.invalidateGlobal(this.grpcSdk);
    this.grpcSdk.bus?.publish('authorization:update:resource', JSON.stringify(res));
    return { resourceDefinition: res, status: 'processed' };
  }

  /** With `keepRelations` they give access again once the type is created again. */
  async deleteResource(name: string, keepRelations = false) {
    const resourceDefinition = await ResourceDefinition.getInstance().findOne({ name });
    if (!resourceDefinition) throw new Error('Resource not found');
    // It also runs later, for relations and rows that are being created meanwhile.
    await QueueController.getInstance().prepareCheck({ deleted: name });
    if (!keepRelations) await this.relationsController.removeResource(name);
    const deleted = await ResourceDefinition.getInstance().deleteOne({ name });
    // again, as no other relations follow now
    if (!keepRelations) await this.relationsController.removeResource(name);
    await this.indexController.checkIndex({ deleted: name });
    return deleted;
  }

  async findResourceDefinition(name: string) {
    const resourceDefinition = await ResourceDefinition.getInstance().findOne({ name });
    if (!resourceDefinition) throw new Error('Resource not found');
    return resourceDefinition;
  }

  async findResourceDefinitionById(id: string) {
    const resourceDefinition = await ResourceDefinition.getInstance().findOne({
      _id: id,
    });
    if (!resourceDefinition) throw new Error('Resource not found');
    return resourceDefinition;
  }
}

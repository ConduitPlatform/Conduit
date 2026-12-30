import {
  ConduitGrpcSdk,
  CreateRelationsRequest,
  DatabaseProvider,
  GrpcRequest,
  GrpcResponse,
  HealthCheckStatus,
  hasConduitCode,
} from '@conduitplatform/grpc-sdk';
import path from 'path';
import AppConfigSchema, { Config } from './config/index.js';
import * as models from './models/index.js';
import { runMigrations } from './migrations/index.js';
import metricsSchema from './metrics/index.js';
import {
  AllowedResourcesRequest,
  AllowedResourcesResponse,
  Decision,
  DeleteResourceRequest,
  FindRelationRequest,
  PermissionCheck,
  PermissionRequest,
  Relation,
  Resource,
  Resource_Permission,
  Resource_Relation,
  ResourceAccessListRequest,
  ResourceModificationAcknowledgement,
  ResourceModificationAcknowledgement_Status,
  SubjectPermissionsRequest,
  SubjectPermissionsResponse,
} from './protoTypes/authorization.js';
import {
  IndexController,
  PermissionsController,
  QueueController,
  RelationsController,
  ResourceController,
} from './controllers/index.js';
import { AdminHandlers } from './admin/index.js';
import { errors } from './errors.js';
import {
  ConfigController,
  ManagedModule,
  sanitizeDocumentsForExport,
  type ExportableResource,
  type ExportResult,
  type ImportResult,
  grpcCallbackError,
} from '@conduitplatform/module-tools';
import { Empty } from './protoTypes/google/protobuf/empty.js';
import { AuthorizationRouter } from './router/index.js';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export default class Authorization extends ManagedModule<Config> {
  configSchema = AppConfigSchema;
  service = {
    protoPath: path.resolve(__dirname, 'authorization.proto'),
    protoDescription: 'authorization.Authorization',
    functions: {
      defineResource: this.defineResource.bind(this),
      deleteResource: this.deleteResource.bind(this),
      updateResource: this.updateResource.bind(this),
      createRelation: this.createRelation.bind(this),
      createRelations: this.createRelations.bind(this),
      grantPermission: this.grantPermission.bind(this),
      removePermission: this.removePermission.bind(this),
      deleteRelation: this.deleteRelation.bind(this),
      deleteAllRelations: this.deleteAllRelations.bind(this),
      findRelation: this.findRelation.bind(this),
      getAllowedResources: this.getAllowedResources.bind(this),
      can: this.can.bind(this),
      getSubjectPermissions: this.getSubjectPermissions.bind(this),
      createResourceAccessList: this.createResourceAccessList.bind(this),
    },
  };
  protected metricsSchema = metricsSchema;
  private adminRouter: AdminHandlers;
  private clientRouter: AuthorizationRouter;
  private indexController: IndexController;
  private permissionsController: PermissionsController;
  private relationsController: RelationsController;
  private resourceController: ResourceController;
  private database: DatabaseProvider;
  private queueController: QueueController;

  constructor(peerManifestRoot?: string) {
    super('authorization', peerManifestRoot);
    this.updateHealth(HealthCheckStatus.UNKNOWN, true);
  }

  async onServerStart() {
    await this.awaitPeersFromManifest();
    this.database = this.grpcSdk.database!;
  }

  async onConfig() {
    const config = ConfigController.getInstance().config;
    if (!config.active) {
      this.disposeDeclaredPeerWatches();
      this.updateHealth(HealthCheckStatus.NOT_SERVING);
    } else {
      await this.registerSchemas();
      await runMigrations(this.grpcSdk);
      this.queueController = QueueController.getInstance(this.grpcSdk);
      this.queueController.addRelationIndexWorker();
      this.queueController.addConnectionWorker();
      this.indexController = IndexController.getInstance(this.grpcSdk);
      this.relationsController = RelationsController.getInstance(this.grpcSdk);
      this.permissionsController = PermissionsController.getInstance(this.grpcSdk);
      this.resourceController = ResourceController.getInstance(this.grpcSdk);
      void this.indexController.watchRows();
      this.adminRouter = new AdminHandlers(this.grpcServer, this.grpcSdk);
      this.clientRouter = new AuthorizationRouter(this.grpcServer, this.grpcSdk);
      this.registerDeclaredPeerWatches();
      this.updateHealth(HealthCheckStatus.SERVING);
    }
  }

  protected override onDeclaredPeerConnectionUpdate(
    moduleName: string,
    serving: boolean,
  ): void {
    if (moduleName === 'router' && serving) {
      void this.clientRouter?.registerClientRoutes();
    }
  }

  // Framework export/import (GitOps)
  protected getExportableResources(): ExportableResource[] {
    return [
      {
        type: 'resourceDefinitions',
        description: 'Authorization resource definitions',
        priority: 5,
      },
    ];
  }

  protected async exportResources(resourceTypes?: string[]): Promise<ExportResult> {
    if (!this.database) return {};
    if (
      resourceTypes &&
      resourceTypes.length > 0 &&
      !resourceTypes.includes('resourceDefinitions')
    )
      return {};
    const docs = await models.ResourceDefinition.getInstance(this.database).findMany({});
    return {
      resourceDefinitions: sanitizeDocumentsForExport(
        docs as unknown as Record<string, unknown>[],
      ),
    };
  }

  protected async importResources(data: ExportResult): Promise<ImportResult> {
    if (!this.database) return {};
    const result: ImportResult = {
      resourceDefinitions: { created: 0, updated: 0, failed: 0, errors: [] },
    };
    const model = models.ResourceDefinition.getInstance(this.database);
    for (const rec of data.resourceDefinitions ?? []) {
      const r = rec as Record<string, unknown>;
      const name = r.name;
      if (name == null || name === '') {
        result.resourceDefinitions.failed += 1;
        result.resourceDefinitions.errors.push('Missing name');
        continue;
      }
      try {
        let existing: unknown;
        if (this.resourceController) {
          existing = await this.resourceController.importDefinition(
            rec as models.ResourceDefinition,
          );
        } else {
          // switched off: the next start checks the index
          existing = await model.findOne({ name });
          await (existing ? model.updateOne({ name }, r) : model.create(r));
        }
        result.resourceDefinitions[existing ? 'updated' : 'created'] += 1;
      } catch (e) {
        result.resourceDefinitions.failed += 1;
        result.resourceDefinitions.errors.push(
          `${String(name)}: ${(e as Error).message}`,
        );
      }
    }
    return result;
  }

  async defineResource(
    call: GrpcRequest<Resource>,
    callback: GrpcResponse<ResourceModificationAcknowledgement>,
  ) {
    const { name, relations, permissions, version } = call.request;
    const resource = this.createResourceObject(name, relations, permissions, version);
    const res = await this.resourceController.createResource(resource);
    ConduitGrpcSdk.Logger.info(`Resource ${name} created`);
    callback(null, {
      status:
        res.status === 'processed'
          ? ResourceModificationAcknowledgement_Status.PROCESSED
          : res.status === 'acknowledged'
            ? ResourceModificationAcknowledgement_Status.ACKNOWLEDGED
            : ResourceModificationAcknowledgement_Status.IGNORED,
    });
  }

  async updateResource(
    call: GrpcRequest<Resource>,
    callback: GrpcResponse<ResourceModificationAcknowledgement>,
  ) {
    const { name, relations, permissions, version } = call.request;
    const resource = this.createResourceObject(name, relations, permissions, version);
    const res = await this.resourceController.updateResourceDefinition(
      { name: resource.name },
      resource,
    );
    callback(null, {
      status:
        res.status === 'processed'
          ? ResourceModificationAcknowledgement_Status.PROCESSED
          : res.status === 'acknowledged'
            ? ResourceModificationAcknowledgement_Status.ACKNOWLEDGED
            : ResourceModificationAcknowledgement_Status.IGNORED,
    });
  }

  async deleteResource(
    call: GrpcRequest<DeleteResourceRequest>,
    callback: GrpcResponse<Empty>,
  ) {
    const { name } = call.request;
    await this.resourceController.deleteResource(name);
    callback(null, {});
  }

  async createRelation(call: GrpcRequest<Relation>, callback: GrpcResponse<Empty>) {
    const { relation, resource, subject } = call.request;
    await this.relationsController.createRelation(subject, relation, resource);
    callback(null, {});
  }

  async createRelations(
    call: GrpcRequest<CreateRelationsRequest>,
    callback: GrpcResponse<Empty>,
  ) {
    const subject = call.request.subject;
    const relation = call.request.relation;
    const resources = call.request.resources;
    await this.relationsController.createRelations(subject, relation, resources);
    callback(null, {});
  }

  async deleteRelation(call: GrpcRequest<Relation>, callback: GrpcResponse<Empty>) {
    const { relation, resource, subject } = call.request;
    await this.relationsController.deleteRelation(subject, relation, resource);
    callback(null, {});
  }

  async deleteAllRelations(call: GrpcRequest<Relation>, callback: GrpcResponse<Empty>) {
    const { resource, subject } = call.request;
    // Started while switched off, the module has loaded nothing. The relations stored
    // before are removed all the same: they would count again once it is switched on.
    const loaded = !!this.relationsController;
    if (!loaded) {
      Object.values(models).forEach(model => model.getInstance(this.database));
      IndexController.getInstance(this.grpcSdk);
    }
    try {
      await RelationsController.getInstance(this.grpcSdk).deleteAllRelations({
        subject,
        resource,
      });
    } catch (e) {
      // having no relations is a normal outcome, anything else is for the caller to handle
      const nothingStored =
        hasConduitCode(e, 'RELATION_NOT_FOUND') ||
        (!loaded && hasConduitCode(e, 'SCHEMA_NOT_FOUND'));
      if (!nothingStored) throw e;
    }
    callback(null, {});
  }

  async findRelation(
    call: GrpcRequest<FindRelationRequest>,
    callback: GrpcResponse<Empty>,
  ) {
    const { relation, resource, subject, resourceType, subjectType, skip, limit } =
      call.request;
    if (!subject && !relation && !resource && !subjectType && !resourceType) {
      return callback(grpcCallbackError(errors.SEARCH_FILTER_REQUIRED));
    }
    const [relations, count] = await this.relationsController.findRelations(
      {
        relation,
        resource,
        subject,
        resourceType,
        subjectType,
      },
      skip,
      limit,
    );
    callback(null, { relations, count });
  }

  async getAllowedResources(
    call: GrpcRequest<AllowedResourcesRequest>,
    callback: GrpcResponse<AllowedResourcesResponse>,
  ) {
    const { subject, action, resourceType, skip, limit } = call.request;
    const { resources, count } = await this.permissionsController.findPermissions(
      subject,
      action,
      resourceType,
      skip,
      limit,
    );
    callback(null, { resources, count });
  }

  async createResourceAccessList(
    call: GrpcRequest<ResourceAccessListRequest>,
    callback: GrpcResponse<Empty>,
  ) {
    const { subject, action, resourceType, viewName: requestedViewName } = call.request;
    const viewName = await this.permissionsController.createAccessList(
      subject,
      action,
      resourceType,
      requestedViewName,
    );
    callback(null, { viewName });
  }

  async getSubjectPermissions(
    call: GrpcRequest<SubjectPermissionsRequest>,
    callback: GrpcResponse<SubjectPermissionsResponse>,
  ) {
    const { subject, resource, actionPrefix } = call.request;
    const permissions = await this.permissionsController.getSubjectPermissions(
      subject,
      resource,
      actionPrefix,
    );
    callback(null, { permissions });
  }

  async can(call: GrpcRequest<PermissionCheck>, callback: GrpcResponse<Decision>) {
    const { subject, resource, actions } = call.request;
    let allow = false;
    for (const action of actions) {
      allow = await this.permissionsController.can(subject, action, resource);
      if (allow) break;
    }
    callback(null, { allow });
  }

  async grantPermission(
    call: GrpcRequest<PermissionRequest>,
    callback: GrpcResponse<Empty>,
  ) {
    const { subject, resource, action } = call.request;
    await this.permissionsController.grantPermission(subject, action, resource);
    callback(null, {});
  }

  async removePermission(
    call: GrpcRequest<PermissionRequest>,
    callback: GrpcResponse<Empty>,
  ) {
    const { subject, resource, action } = call.request;
    await this.permissionsController.removePermission(subject, action, resource);

    callback(null, {});
  }

  async initializeMetrics() {
    // for (const metric of Object.values(metricsConfig)) {
    //   this.grpcSdk.registerMetric(metric.type, metric.config);
    // }
  }

  createResourceObject(
    name: string,
    relations: Resource_Relation[],
    permissions: Resource_Permission[],
    version?: number,
  ) {
    const resource: {
      name: string;
      relations?: { [key: string]: string | string[] };
      permissions?: { [key: string]: string | string[] };
      version?: number;
    } = {
      name,
      version,
    };
    resource.relations = {};
    relations.forEach(relation => {
      resource.relations![relation.name] = relation.resourceType;
    });
    resource.permissions = {};
    permissions.forEach(permission => {
      resource.permissions![permission.name] = permission.roles;
    });
    return resource;
  }

  protected async registerSchemas(): Promise<unknown> {
    const databaseType = await this.database.getDatabaseType().then(r => r.result);
    models.ObjectIndex.fitIndexes(databaseType);
    const promises = Object.values(models).map(model => {
      const modelInstance = model.getInstance(this.database);
      return this.database
        .createSchemaFromAdapter(modelInstance)
        .then(() => this.database.migrate(modelInstance.name));
    });
    return Promise.all(promises);
  }
}

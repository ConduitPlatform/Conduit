import {
  ConduitGrpcSdk,
  ArrayConduitModel,
  ConduitRouteActions,
  ConduitRouteReturnDefinition,
  TYPE,
} from '@conduitplatform/grpc-sdk';
import {
  ConduitBoolean,
  ConduitJson,
  ConduitNumber,
  ConduitString,
  GrpcServer,
  RoutingManager,
} from '@conduitplatform/module-tools';
import { SequelizeSchema } from '../adapters/sequelize-adapter/SequelizeSchema.js';
import { MongooseSchema } from '../adapters/mongoose-adapter/MongooseSchema.js';
import { DatabaseAdapter } from '../adapters/DatabaseAdapter.js';
import { CustomEndpointsAdmin } from './customEndpoints/customEndpoints.admin.js';
import { DocumentsAdmin } from './documents.admin.js';
import { SchemaAdmin } from './schema.admin.js';
import { SchemaController } from '../controllers/cms/schema.controller.js';
import { CustomEndpointController } from '../controllers/customEndpoints/customEndpoint.controller.js';
import { CustomEndpoints, DeclaredSchema, PendingSchemas } from '../models/index.js';
import { ConduitOptions, SchemaFieldsRequired } from '../interfaces/index.js';
import { errors } from '../errors.js';
import type { RealtimeService } from '../realtime/index.js';

export class AdminHandlers {
  private readonly schemaAdmin: SchemaAdmin;
  private readonly documentsAdmin: DocumentsAdmin;
  private readonly customEndpointsAdmin: CustomEndpointsAdmin;
  private readonly routingManager: RoutingManager;

  constructor(
    private readonly server: GrpcServer,
    private readonly grpcSdk: ConduitGrpcSdk,
    private readonly _activeAdapter: DatabaseAdapter<MongooseSchema | SequelizeSchema>,
    private readonly schemaController: SchemaController,
    private readonly customEndpointController: CustomEndpointController,
    private readonly realtimeService: RealtimeService,
  ) {
    this.schemaAdmin = new SchemaAdmin(
      this.grpcSdk,
      this._activeAdapter,
      this.schemaController,
      this.customEndpointController,
    );
    this.documentsAdmin = new DocumentsAdmin(this.grpcSdk, _activeAdapter);
    this.customEndpointsAdmin = new CustomEndpointsAdmin(
      this.grpcSdk,
      this._activeAdapter,
      this.customEndpointController,
    );
    this.routingManager = new RoutingManager(this.grpcSdk.admin, this.server);
    this.registerAdminRoutes();
  }

  private registerAdminRoutes() {
    this.routingManager.clear();
    // Schemas
    this.routingManager.route(
      {
        path: '/schemas/export',
        action: ConduitRouteActions.GET,
        description: `Exports all database-owned schemas, with CMS on or off, and all database-owned extensions.`,
      },
      new ConduitRouteReturnDefinition('ExportSchemas', {
        schemas: [ConduitJson.Required],
        extensions: [ConduitJson.Required],
      }),
      this.schemaAdmin.exportSchemas.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/import',
        action: ConduitRouteActions.POST,
        errors: [
          errors.SCHEMA_IMPORT_OWNED,
          errors.EXTENSION_SCHEMA_MISSING,
          errors.SCHEMA_NOT_FOUND,
          errors.SCHEMA_NOT_EXTENDABLE,
          errors.EXTENSION_FIELD_CONSTRAINT_INVALID,
          errors.EXTENSION_FIELD_DUPLICATE,
          errors.SCHEMA_SYSTEM_PROTECTED,
          errors.SCHEMA_NOT_OWNED,
          errors.SCHEMA_FIELDS_INVALID,
          errors.SCHEMA_OPTIONS_INVALID,
          errors.SCHEMA_FIELD_CHANGE_FORBIDDEN,
          errors.VECTOR_FIELD_INVALID,
          errors.VECTOR_DIMENSIONS_INVALID,
          errors.VECTOR_SIMILARITY_INVALID,
          errors.SCHEMA_OPERATION_FAILED,
        ],
        description: `Imports database-owned schemas and extensions. Doesn't drop non-specified extensions or the data of non-specified fields, refuses type changes and relations to missing schemas, and keeps the options of existing schemas.`,
        mcp: false,
        bodyParams: {
          schemas: { type: [TYPE.JSON], required: true },
          extensions: { type: [TYPE.JSON], required: false },
        },
      },
      new ConduitRouteReturnDefinition('ImportSchemas', 'String'),
      this.schemaAdmin.importSchemas.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/owners',
        action: ConduitRouteActions.GET,
        description: `Returns queried schema owner modules.`,
        queryParams: {
          sort: ConduitString.Optional,
        },
      },
      new ConduitRouteReturnDefinition('GetSchemaOwners', {
        modules: [ConduitString.Required],
      }),
      this.schemaAdmin.getSchemaOwners.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/extensions',
        action: ConduitRouteActions.GET,
        errors: [errors.SCHEMA_OPERATION_FAILED],
        description: `Returns queried schema extensions and their total count.`,
        queryParams: {
          skip: ConduitNumber.Optional,
          limit: ConduitNumber.Optional,
          sort: ConduitString.Optional,
        },
      },
      new ConduitRouteReturnDefinition('GetSchemasExtensions', {
        schemasExtensions: [ConduitJson.Required],
        count: ConduitNumber.Required,
      }),
      this.schemaAdmin.getSchemasExtensions.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/system',
        action: ConduitRouteActions.GET,
        description: `Returns Database-owned system schema names. Used for CMS operation validations.`,
      },
      new ConduitRouteReturnDefinition('GetDbSystemSchemas', {
        databaseSystemSchemas: [ConduitString.Required],
      }),
      this.schemaAdmin.getDbSystemSchemas.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/:id',
        action: ConduitRouteActions.GET,
        errors: [errors.SCHEMA_NOT_FOUND],
        description: `Returns a schema.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
      },
      new ConduitRouteReturnDefinition('GetSchema', '_DeclaredSchema'),
      this.schemaAdmin.getSchema.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas',
        action: ConduitRouteActions.GET,
        description: `Returns queried schemas and their total count.`,
        queryParams: {
          skip: ConduitNumber.Optional,
          limit: ConduitNumber.Optional,
          sort: ConduitString.Optional,
          search: ConduitString.Optional,
          enabled: ConduitBoolean.Optional,
          owner: [ConduitString.Optional],
        },
      },
      new ConduitRouteReturnDefinition('GetSchemas', {
        schemas: ['_DeclaredSchema'],
        count: ConduitNumber.Required,
      }),
      this.schemaAdmin.getSchemas.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas',
        action: ConduitRouteActions.POST,
        errors: [
          errors.SCHEMA_NAME_TAKEN,
          errors.SCHEMA_AUTHORIZATION_UNAVAILABLE,
          errors.SCHEMA_NAME_INVALID,
          errors.SCHEMA_OPTIONS_INVALID,
          errors.SCHEMA_SYSTEM_PROTECTED,
          errors.SCHEMA_NOT_OWNED,
          errors.SCHEMA_FIELDS_INVALID,
          errors.SCHEMA_FIELD_CHANGE_FORBIDDEN,
          errors.VECTOR_FIELD_INVALID,
          errors.VECTOR_DIMENSIONS_INVALID,
          errors.VECTOR_SIMILARITY_INVALID,
          errors.SCHEMA_OPERATION_FAILED,
        ],
        description: `Creates a new schema.`,
        bodyParams: {
          name: ConduitString.Required,
          fields: SchemaFieldsRequired,
          conduitOptions: ConduitOptions,
          timestamps: ConduitBoolean.Optional,
        },
      },
      new ConduitRouteReturnDefinition('CreateSchema', '_DeclaredSchema'),
      this.schemaAdmin.createSchema.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/:id',
        action: ConduitRouteActions.UPDATE,
        errors: [
          errors.CMS_SCHEMA_NOT_FOUND,
          errors.SCHEMA_NAME_INVALID,
          errors.SCHEMA_OPTIONS_INVALID,
          errors.SCHEMA_AUTHORIZATION_UNAVAILABLE,
          errors.SCHEMA_SYSTEM_PROTECTED,
          errors.SCHEMA_NOT_OWNED,
          errors.SCHEMA_FIELDS_INVALID,
          errors.EXTENSION_FIELD_DUPLICATE,
          errors.SCHEMA_FIELD_CHANGE_FORBIDDEN,
          errors.VECTOR_FIELD_INVALID,
          errors.VECTOR_DIMENSIONS_INVALID,
          errors.VECTOR_SIMILARITY_INVALID,
          errors.SCHEMA_OPERATION_FAILED,
        ],
        description: `Replaces the entire schema fields map. Call GET /database/schemas/:id first and send the complete merged fields object. Optionally update conduitOptions. Turning conduitOptions.authorization.enabled on deletes all documents of the schema.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
        bodyParams: {
          fields: SchemaFieldsRequired,
          conduitOptions: ConduitOptions,
        },
      },
      new ConduitRouteReturnDefinition('PutSchema', '_DeclaredSchema'),
      this.schemaAdmin.putSchema.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/:id',
        action: ConduitRouteActions.PATCH,
        errors: [
          errors.CMS_SCHEMA_NOT_FOUND,
          errors.SCHEMA_NAME_INVALID,
          errors.SCHEMA_OPTIONS_INVALID,
          errors.SCHEMA_AUTHORIZATION_UNAVAILABLE,
          errors.SCHEMA_SYSTEM_PROTECTED,
          errors.SCHEMA_NOT_OWNED,
          errors.SCHEMA_FIELDS_INVALID,
          errors.EXTENSION_FIELD_DUPLICATE,
          errors.SCHEMA_FIELD_CHANGE_FORBIDDEN,
          errors.VECTOR_FIELD_INVALID,
          errors.VECTOR_DIMENSIONS_INVALID,
          errors.VECTOR_SIMILARITY_INVALID,
          errors.SCHEMA_OPERATION_FAILED,
        ],
        description: `Updates schema settings (conduitOptions). Use PUT /database/schemas/:id for fields: sending them here is deprecated and replaces the entire fields map as well. Turning conduitOptions.authorization.enabled on deletes all documents of the schema.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
        bodyParams: {
          fields: ConduitJson.Optional,
          conduitOptions: ConduitOptions,
        },
      },
      new ConduitRouteReturnDefinition('PatchSchema', '_DeclaredSchema'),
      this.schemaAdmin.patchSchema.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas',
        action: ConduitRouteActions.DELETE,
        errors: [
          errors.SCHEMA_IDS_REQUIRED,
          errors.SCHEMA_IDS_INVALID,
          errors.SCHEMA_IN_USE_BY_CUSTOM_ENDPOINT,
          errors.SCHEMA_NOT_FOUND,
          errors.SCHEMA_NOT_OWNED,
          errors.SCHEMA_OPERATION_FAILED,
        ],
        description: `Deletes queried schemas.`,
        queryParams: {
          ids: { type: [TYPE.String], required: true }, // handler array check is still required
          deleteData: { type: TYPE.Boolean, required: true },
        },
      },
      new ConduitRouteReturnDefinition('DeleteSchemas', 'String'),
      this.schemaAdmin.deleteSchemas.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/:id',
        action: ConduitRouteActions.DELETE,
        errors: [
          errors.CMS_SCHEMA_NOT_FOUND,
          errors.SCHEMA_IN_USE_BY_CUSTOM_ENDPOINT,
          errors.SCHEMA_NOT_FOUND,
          errors.SCHEMA_NOT_OWNED,
          errors.SCHEMA_OPERATION_FAILED,
        ],
        description: `Deletes a schema.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
        queryParams: {
          deleteData: ConduitBoolean.Required,
        },
      },
      new ConduitRouteReturnDefinition('DeleteSchema', 'String'),
      this.schemaAdmin.deleteSchema.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/toggle',
        action: ConduitRouteActions.POST,
        errors: [
          errors.SCHEMA_IDS_REQUIRED,
          errors.SCHEMA_IDS_INVALID,
          errors.SCHEMA_TOGGLE_FAILED,
        ],
        description: `Enables/disables queried schemas.`,
        bodyParams: {
          ids: [ConduitString.Required], // handler array check is still required
          enabled: ConduitBoolean.Required,
        },
      },
      new ConduitRouteReturnDefinition('ToggleSchemas', {
        updatedSchemas: ['_DeclaredSchema'],
        enabled: ConduitBoolean.Required,
      }),
      this.schemaAdmin.toggleSchemas.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/:id/toggle',
        action: ConduitRouteActions.POST,
        errors: [errors.CMS_SCHEMA_NOT_FOUND, errors.SCHEMA_TOGGLE_FAILED],
        description: `Enables/disables a schema.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
      },
      new ConduitRouteReturnDefinition('ToggleSchema', {
        name: ConduitString.Required,
        enabled: ConduitBoolean.Required,
      }),
      this.schemaAdmin.toggleSchema.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/:schemaId/extensions',
        action: ConduitRouteActions.POST,
        errors: [
          errors.SCHEMA_NOT_FOUND,
          errors.SCHEMA_NOT_EXTENDABLE,
          errors.EXTENSION_FIELD_CONSTRAINT_INVALID,
          errors.EXTENSION_FIELD_DUPLICATE,
          errors.SCHEMA_FIELDS_INVALID,
          errors.SCHEMA_OPERATION_FAILED,
        ],
        description: `Sets a database-owned extension for target schema, expanding it 
                        with additional fields. Passing an empty fields object removes the extension.`,
        urlParams: {
          schemaId: { type: TYPE.String, required: true },
        },
        bodyParams: {
          fields: SchemaFieldsRequired,
        },
      },
      new ConduitRouteReturnDefinition('SetSchemaExtension', DeclaredSchema.fields),
      this.schemaAdmin.setSchemaExtension.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/:id/permissions',
        action: ConduitRouteActions.PATCH,
        errors: [
          errors.SCHEMA_OPTIONS_INVALID,
          errors.SCHEMA_NOT_FOUND,
          errors.SCHEMA_PERMISSIONS_UPDATE_FAILED,
        ],
        description: `Updates schema permissions.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
        bodyParams: {
          extendable: ConduitBoolean.Optional,
          canCreate: ConduitBoolean.Optional,
          canModify: ConduitString.Optional,
          canDelete: ConduitBoolean.Optional,
        },
      },
      new ConduitRouteReturnDefinition('SetSchemaPermissions', 'String'),
      this.schemaAdmin.setSchemaPerms.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/introspection',
        action: ConduitRouteActions.GET,
        mcp: false,
        description: `Returns introspection status.`,
      },
      new ConduitRouteReturnDefinition('GetIntrospectionStatus', {
        foreignSchemas: [ConduitString.Required],
        foreignSchemaCount: ConduitNumber.Required,
        pendingSchemas: [ConduitString.Required],
        pendingSchemasCount: ConduitNumber.Required,
        importedSchemas: [ConduitString.Required],
        importedSchemaCount: ConduitNumber.Required,
      }),
      this.schemaAdmin.getIntrospectionStatus.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/introspection',
        action: ConduitRouteActions.POST,
        mcp: false,
        description: `Performs database introspection, registering any unknown
                        collections as pending schemas.`,
      },
      new ConduitRouteReturnDefinition('IntrospectDatabase', 'String'),
      this.schemaAdmin.introspectDatabase.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/introspection/schemas/:id',
        action: ConduitRouteActions.GET,
        errors: [errors.PENDING_SCHEMA_NOT_FOUND],
        mcp: false,
        description: `Returns a pending schema.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
      },
      new ConduitRouteReturnDefinition('GetSPendingSchema', PendingSchemas.fields),
      this.schemaAdmin.getPendingSchema.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/introspection/schemas',
        action: ConduitRouteActions.GET,
        mcp: false,
        description: `Returns queried pending schemas.`,
        queryParams: {
          skip: ConduitNumber.Optional,
          limit: ConduitNumber.Optional,
          sort: ConduitString.Optional,
          search: ConduitString.Optional,
        },
      },
      new ConduitRouteReturnDefinition('GetPendingSchemas', {
        schemas: [PendingSchemas.fields],
      }),
      this.schemaAdmin.getPendingSchemas.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/introspection/schemas/finalize',
        action: ConduitRouteActions.POST,
        errors: [
          errors.SCHEMA_IDS_REQUIRED,
          errors.SCHEMA_SYSTEM_PROTECTED,
          errors.SCHEMA_NOT_OWNED,
          errors.SCHEMA_FIELDS_INVALID,
          errors.SCHEMA_FIELD_CHANGE_FORBIDDEN,
          errors.VECTOR_FIELD_INVALID,
          errors.VECTOR_DIMENSIONS_INVALID,
          errors.VECTOR_SIMILARITY_INVALID,
          errors.SCHEMA_OPERATION_FAILED,
        ],
        mcp: false,
        description: `Converts a previously imported pending schema to a CMS schema.`,
        bodyParams: {
          schemas: { type: [PendingSchemas.fields as ArrayConduitModel], required: true },
        },
      },
      new ConduitRouteReturnDefinition('FinalizeSchemas', TYPE.String),
      this.schemaAdmin.finalizeSchemas.bind(this.schemaAdmin),
    );
    // Documents
    this.routingManager.route(
      {
        path: '/schemas/:schemaName/docs/:id',
        action: ConduitRouteActions.GET,
        errors: [
          errors.SCHEMA_NOT_FOUND,
          errors.DOCUMENT_NOT_FOUND,
          errors.POPULATE_INVALID,
        ],
        description: `Returns a document.`,
        urlParams: {
          schemaName: { type: TYPE.String, required: true },
          id: { type: TYPE.String, required: true },
        },
        queryParams: {
          populate: [ConduitString.Optional],
        },
      },
      new ConduitRouteReturnDefinition('GetDocument', TYPE.JSON),
      this.documentsAdmin.getDocument.bind(this.documentsAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/:schemaName/query',
        action: ConduitRouteActions.POST,
        errors: [
          errors.SCHEMA_NOT_FOUND,
          errors.POPULATE_INVALID,
          errors.RESPONSE_TOO_LARGE,
        ],
        description: `Returns queried documents.`,
        urlParams: {
          schemaName: { type: TYPE.String, required: true },
        },
        queryParams: {
          skip: ConduitNumber.OptionalWith({ min: 0, integer: true }),
          limit: ConduitNumber.OptionalWith({ min: 1, max: 1000, integer: true }),
          sort: ConduitString.Optional,
        },
        bodyParams: {
          query: ConduitJson.Required,
        },
      },
      new ConduitRouteReturnDefinition('GetDocuments', {
        documents: ConduitJson.Required,
        count: ConduitNumber.Required,
      }),
      this.documentsAdmin.getDocuments.bind(this.documentsAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/:schemaName/docs',
        action: ConduitRouteActions.POST,
        errors: [
          errors.SCHEMA_DOCUMENTS_NOT_MODIFIABLE,
          errors.SCHEMA_NOT_FOUND,
          errors.DOCUMENT_UNIQUE_CONFLICT,
          errors.DOCUMENT_VALIDATION_FAILED,
        ],
        description: `Creates a new document.`,
        urlParams: {
          schemaName: { type: TYPE.String, required: true },
        },
        bodyParams: {
          inputDocument: ConduitJson.Required,
        },
      },
      new ConduitRouteReturnDefinition('CreateDocument', TYPE.JSON),
      this.documentsAdmin.createDocument.bind(this.documentsAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/:schemaName/docs/many',
        action: ConduitRouteActions.POST,
        errors: [
          errors.SCHEMA_DOCUMENTS_NOT_MODIFIABLE,
          errors.SCHEMA_NOT_FOUND,
          errors.DOCUMENT_UNIQUE_CONFLICT,
          errors.DOCUMENT_VALIDATION_FAILED,
        ],
        description: `Creates multiple documents.`,
        urlParams: {
          schemaName: { type: TYPE.String, required: true },
        },
        bodyParams: {
          inputDocuments: { type: [TYPE.JSON], required: true },
        },
      },
      new ConduitRouteReturnDefinition('CreateDocuments', {
        docs: [ConduitJson.Required],
      }),
      this.documentsAdmin.createDocuments.bind(this.documentsAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/:schemaName/docs',
        action: ConduitRouteActions.UPDATE,
        errors: [
          errors.SCHEMA_DOCUMENTS_NOT_MODIFIABLE,
          errors.SCHEMA_NOT_FOUND,
          errors.DOCUMENT_NOT_FOUND,
          errors.DOCUMENT_UPDATE_INVALID,
          errors.DOCUMENT_UNIQUE_CONFLICT,
          errors.DOCUMENT_VALIDATION_FAILED,
        ],
        description: `Updates multiple documents.`,
        urlParams: {
          schemaName: { type: TYPE.String, required: true },
        },
        bodyParams: {
          changedDocuments: { type: [TYPE.JSON], required: true },
        },
      },
      new ConduitRouteReturnDefinition('UpdateDocuments', {
        docs: [ConduitJson.Required],
      }),
      this.documentsAdmin.updateDocuments.bind(this.documentsAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/:schemaName/docs/:id',
        action: ConduitRouteActions.UPDATE,
        errors: [
          errors.SCHEMA_DOCUMENTS_NOT_MODIFIABLE,
          errors.SCHEMA_NOT_FOUND,
          errors.DOCUMENT_FIELDS_INVALID,
          errors.DOCUMENT_NOT_FOUND,
          errors.DOCUMENT_UPDATE_INVALID,
          errors.DOCUMENT_UNIQUE_CONFLICT,
          errors.DOCUMENT_VALIDATION_FAILED,
        ],
        description: `Updates a document.`,
        urlParams: {
          schemaName: { type: TYPE.String, required: true },
          id: { type: TYPE.String, required: true },
        },
        bodyParams: {
          changedDocument: ConduitJson.Required,
        },
      },
      new ConduitRouteReturnDefinition('UpdateDocument', TYPE.JSON),
      this.documentsAdmin.updateDocument.bind(this.documentsAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/:schemaName/docs/:id',
        action: ConduitRouteActions.DELETE,
        errors: [errors.SCHEMA_DOCUMENTS_NOT_MODIFIABLE, errors.SCHEMA_NOT_FOUND],
        description: `Deletes a document.`,
        urlParams: {
          schemaName: { type: TYPE.String, required: true },
          id: { type: TYPE.String, required: true },
        },
      },
      new ConduitRouteReturnDefinition('DeleteDocument', 'String'),
      this.documentsAdmin.deleteDocument.bind(this.documentsAdmin),
    );
    // Custom Endpoints
    this.routingManager.route(
      {
        path: '/customEndpoints/export',
        action: ConduitRouteActions.GET,
        description: `Export custom endpoints.`,
      },
      new ConduitRouteReturnDefinition('ExportCustomEndpoints', {
        endpoints: [ConduitJson.Required],
      }),
      this.customEndpointsAdmin.exportCustomEndpoints.bind(this.customEndpointsAdmin),
    );
    this.routingManager.route(
      {
        path: '/customEndpoints/import',
        action: ConduitRouteActions.POST,
        errors: [
          errors.CMS_SCHEMA_NOT_FOUND,
          errors.CUSTOM_ENDPOINT_NOT_ALLOWED,
          errors.CUSTOM_ENDPOINT_INVALID,
          errors.CUSTOM_ENDPOINT_INPUT_INVALID,
          errors.CUSTOM_ENDPOINT_QUERY_INVALID,
          errors.CUSTOM_ENDPOINT_ASSIGNMENT_INVALID,
          errors.CUSTOM_ENDPOINT_OPERATION_FAILED,
        ],
        description: `Import custom endpoints.`,
        bodyParams: {
          endpoints: { type: [TYPE.JSON], required: true },
        },
      },
      new ConduitRouteReturnDefinition('ImportCustomEndpoints', 'String'),
      this.customEndpointsAdmin.importCustomEndpoints.bind(this.customEndpointsAdmin),
    );
    this.routingManager.route(
      {
        path: '/customEndpoints/schemas',
        action: ConduitRouteActions.GET,
        description: `Returns queried schemas with custom endpoints.`,
        queryParams: {
          skip: ConduitNumber.Optional,
          limit: ConduitNumber.Optional,
          sort: ConduitString.Optional,
        },
      },
      new ConduitRouteReturnDefinition('GetSchemasWithCustomEndpoints', {
        schemaNames: [ConduitString.Required],
        schemaIds: [ConduitString.Required],
      }),
      this.customEndpointsAdmin.getSchemasWithCustomEndpoints.bind(
        this.customEndpointsAdmin,
      ),
    );
    this.routingManager.route(
      {
        path: '/customEndpoints/:id',
        action: ConduitRouteActions.GET,
        errors: [errors.CUSTOM_ENDPOINT_NOT_FOUND],
        description: `Returns a custom endpoint.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
      },
      new ConduitRouteReturnDefinition('GetCustomEndpoint', CustomEndpoints.fields),
      this.customEndpointsAdmin.getCustomEndpoint.bind(this.customEndpointsAdmin),
    );
    this.routingManager.route(
      {
        path: '/customEndpoints',
        action: ConduitRouteActions.GET,
        description: `Returns queried custom endpoints and their total count.`,
        queryParams: {
          skip: ConduitNumber.Optional,
          limit: ConduitNumber.Optional,
          sort: ConduitString.Optional,
          search: ConduitString.Optional,
          operation: ConduitNumber.Optional,
          schemaName: [ConduitString.Optional],
        },
      },
      new ConduitRouteReturnDefinition('GetCustomEndpoints', {
        customEndpoints: [CustomEndpoints.fields],
        count: ConduitNumber.Required,
      }),
      this.customEndpointsAdmin.getCustomEndpoints.bind(this.customEndpointsAdmin),
    );
    this.routingManager.route(
      {
        path: '/customEndpoints',
        action: ConduitRouteActions.POST,
        errors: [
          errors.CUSTOM_ENDPOINT_EXISTS,
          errors.CMS_SCHEMA_NOT_FOUND,
          errors.CUSTOM_ENDPOINT_NOT_ALLOWED,
          errors.CUSTOM_ENDPOINT_AUTH_REQUIRED,
          errors.CUSTOM_ENDPOINT_INVALID,
          errors.CUSTOM_ENDPOINT_INPUT_INVALID,
          errors.CUSTOM_ENDPOINT_QUERY_INVALID,
          errors.CUSTOM_ENDPOINT_ASSIGNMENT_INVALID,
          errors.CUSTOM_ENDPOINT_OPERATION_FAILED,
        ],
        description: `Creates a new custom endpoint.`,
        bodyParams: {
          name: ConduitString.Required,
          operation: ConduitNumber.Required,
          selectedSchema: ConduitString.Optional,
          selectedSchemaName: ConduitString.Optional,
          query: ConduitJson.Optional,
          inputs: { type: [TYPE.JSON], required: false },
          assignments: { type: [TYPE.JSON], required: false },
          authentication: ConduitBoolean.Optional,
          sorted: ConduitBoolean.Optional,
          paginated: ConduitBoolean.Optional,
        },
      },
      new ConduitRouteReturnDefinition('CreateCustomEndpoint', CustomEndpoints.fields),
      this.customEndpointsAdmin.createCustomEndpoint.bind(this.customEndpointsAdmin),
    );
    this.routingManager.route(
      {
        path: '/customEndpoints/:id',
        action: ConduitRouteActions.PATCH,
        errors: [
          errors.CUSTOM_ENDPOINT_NOT_FOUND,
          errors.CMS_SCHEMA_NOT_FOUND,
          errors.CUSTOM_ENDPOINT_NOT_ALLOWED,
          errors.CUSTOM_ENDPOINT_AUTH_REQUIRED,
          errors.CUSTOM_ENDPOINT_INVALID,
          errors.CUSTOM_ENDPOINT_INPUT_INVALID,
          errors.CUSTOM_ENDPOINT_QUERY_INVALID,
          errors.CUSTOM_ENDPOINT_ASSIGNMENT_INVALID,
          errors.CUSTOM_ENDPOINT_OPERATION_FAILED,
        ],
        description: `Updates a custom endpoint.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
        bodyParams: {
          selectedSchema: ConduitString.Optional,
          selectedSchemaName: ConduitString.Optional,
          query: ConduitJson.Optional,
          inputs: { type: [TYPE.JSON], required: false },
          assignments: { type: [TYPE.JSON], required: false },
          authentication: ConduitBoolean.Optional,
          sorted: ConduitBoolean.Optional,
          paginated: ConduitBoolean.Optional,
        },
      },
      new ConduitRouteReturnDefinition('PatchCustomEndpoint', CustomEndpoints.fields),
      this.customEndpointsAdmin.patchCustomEndpoint.bind(this.customEndpointsAdmin),
    );
    this.routingManager.route(
      {
        path: '/customEndpoints/:id',
        action: ConduitRouteActions.DELETE,
        errors: [
          errors.CUSTOM_ENDPOINT_INVALID,
          errors.CUSTOM_ENDPOINT_NOT_FOUND,
          errors.CUSTOM_ENDPOINT_OPERATION_FAILED,
        ],
        description: `Deletes a custom endpoint.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
      },
      new ConduitRouteReturnDefinition('deleteCustomEndpoint', 'String'),
      this.customEndpointsAdmin.deleteCustomEndpoint.bind(this.customEndpointsAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/:schemaId/cms/operation/:operation/details',
        action: ConduitRouteActions.GET,
        errors: [
          errors.CUSTOM_ENDPOINT_INVALID,
          errors.CMS_SCHEMA_NOT_FOUND,
          errors.CUSTOM_ENDPOINT_NOT_ALLOWED,
        ],
        description:
          'Returns accessible schema fields for target CMS operation (applicable for custom endpoints)',
        urlParams: {
          schemaId: ConduitString.Required,
          operation: ConduitNumber.Required,
        },
      },
      new ConduitRouteReturnDefinition('schemaDetailsForOperation', {
        schemaId: ConduitString.Required,
        schemaName: ConduitString.Required,
        accessibleFields: ConduitJson.Required,
      }),
      this.customEndpointsAdmin.schemaDetailsForOperation.bind(this.customEndpointsAdmin),
    );
    this.routingManager.route(
      {
        path: '/indexes/export',
        action: ConduitRouteActions.GET,
        description: `Exports schema indexes. Admin-only and paginated.`,
        queryParams: {
          skip: ConduitNumber.OptionalWith({ min: 0, integer: true }),
          limit: ConduitNumber.OptionalWith({ min: 1, max: 1000, integer: true }),
        },
      },
      new ConduitRouteReturnDefinition('ExportSchemaIndexes', {
        indexes: [ConduitJson.Required],
        count: ConduitNumber.Required,
      }),
      this.schemaAdmin.exportIndexes.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/indexes/import',
        action: ConduitRouteActions.POST,
        errors: [
          errors.INDEX_DEFINITION_INVALID,
          errors.SCHEMA_NOT_FOUND,
          errors.INDEX_UNIQUE_NOT_ALLOWED,
          errors.INDEX_OPERATION_FAILED,
        ],
        description: `Imports schema indexes. Skips indexes that already exist by name. Unique indexes respect schema owner privilege.`,
        mcp: false,
        bodyParams: {
          indexes: { type: [TYPE.JSON], required: true },
        },
      },
      new ConduitRouteReturnDefinition('ImportSchemaIndexes', 'String'),
      this.schemaAdmin.importIndexes.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/:id/indexes',
        action: ConduitRouteActions.POST,
        errors: [
          errors.SCHEMA_NOT_FOUND,
          errors.INDEX_DEFINITION_INVALID,
          errors.INDEX_UNIQUE_NOT_ALLOWED,
          errors.INDEX_OPERATION_FAILED,
        ],
        description: `Creates indexes for a schema.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
        bodyParams: {
          indexes: [ConduitJson.Required],
        },
      },
      new ConduitRouteReturnDefinition('CreateSchemaIndexes', 'String'),
      this.schemaAdmin.createIndexes.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/:id/indexes',
        action: ConduitRouteActions.GET,
        errors: [errors.SCHEMA_NOT_FOUND],
        description: `Returns indexes of a schema.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
      },
      new ConduitRouteReturnDefinition('getSchemaIndexes', {
        indexes: [ConduitJson.Required],
      }),
      this.schemaAdmin.getIndexes.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/:id/indexes',
        action: ConduitRouteActions.DELETE,
        errors: [
          errors.SCHEMA_NOT_FOUND,
          errors.INDEX_DEFINITION_INVALID,
          errors.INDEX_OPERATION_FAILED,
        ],
        description: `Deletes indexes of a schema.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
        queryParams: {
          indexNames: { type: [TYPE.String], required: true },
        },
      },
      new ConduitRouteReturnDefinition('deleteIndexes', 'String'),
      this.schemaAdmin.deleteIndexes.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/vector/capabilities',
        action: ConduitRouteActions.GET,
        description: `Returns vector storage, index, and search capabilities for the active database.`,
        queryParams: {
          schemaName: ConduitString.Optional,
        },
      },
      new ConduitRouteReturnDefinition('getVectorCapabilities', {
        supported: { type: TYPE.Boolean, required: true },
        storage: { type: TYPE.Boolean, required: true },
        indexing: { type: TYPE.Boolean, required: true },
        search: { type: TYPE.Boolean, required: true },
        provider: ConduitString.Required,
        reason: ConduitString.Optional,
      }),
      this.schemaAdmin.getVectorCapabilities.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/:id/vector-indexes',
        action: ConduitRouteActions.POST,
        errors: [
          errors.SCHEMA_NOT_FOUND,
          errors.VECTOR_INDEX_INVALID,
          errors.VECTOR_FIELD_INVALID,
          errors.VECTOR_DIMENSIONS_INVALID,
          errors.VECTOR_SIMILARITY_INVALID,
          errors.VECTOR_INDEX_CONFLICT,
          errors.VECTOR_UNSUPPORTED,
          errors.VECTOR_INDEX_COMMANDS_UNAVAILABLE,
        ],
        description: `Creates a vector index for a schema.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
        bodyParams: {
          index: ConduitJson.Required,
        },
      } as any,
      new ConduitRouteReturnDefinition('createVectorIndex', 'String'),
      this.schemaAdmin.createVectorIndex.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/:id/vector-indexes',
        action: ConduitRouteActions.GET,
        errors: [errors.SCHEMA_NOT_FOUND, errors.VECTOR_UNSUPPORTED],
        description: `Returns vector indexes of a schema.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
      },
      new ConduitRouteReturnDefinition('getVectorIndexes', {
        indexes: [ConduitJson.Required],
      }),
      this.schemaAdmin.getVectorIndexes.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/:id/vector-indexes/:indexName',
        action: ConduitRouteActions.DELETE,
        errors: [
          errors.SCHEMA_NOT_FOUND,
          errors.VECTOR_INDEX_NOT_FOUND,
          errors.VECTOR_INDEX_INVALID,
          errors.VECTOR_UNSUPPORTED,
          errors.VECTOR_INDEX_COMMANDS_UNAVAILABLE,
        ],
        description: `Deletes a vector index of a schema.`,
        urlParams: {
          id: { type: TYPE.String, required: true },
          indexName: ConduitString.Required,
        },
      },
      new ConduitRouteReturnDefinition('deleteVectorIndex', 'String'),
      this.schemaAdmin.deleteVectorIndex.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/schemas/:schemaName/vector-search',
        action: ConduitRouteActions.POST,
        errors: [
          errors.SCHEMA_NOT_FOUND,
          errors.VECTOR_UNSUPPORTED,
          errors.VECTOR_FIELD_INVALID,
          errors.VECTOR_DIMENSIONS_INVALID,
          errors.VECTOR_SIMILARITY_INVALID,
          errors.VECTOR_INDEX_UNAVAILABLE,
          errors.VECTOR_INDEX_NOT_QUERYABLE,
          errors.VECTOR_SEARCH_FILTER_INVALID,
          errors.VECTOR_SEARCH_LIMITS_INVALID,
          errors.VECTOR_SEARCH_NOT_PERMITTED,
        ],
        description: `Runs vector search for a schema.`,
        urlParams: {
          schemaName: ConduitString.Required,
        },
        bodyParams: {
          field: ConduitString.Required,
          vector: [ConduitNumber.Required],
          indexName: ConduitString.Optional,
          filter: ConduitJson.Optional,
          limit: ConduitNumber.Optional,
          numCandidates: ConduitNumber.Optional,
          select: ConduitString.Optional,
          scope: ConduitString.Optional,
        },
      } as any,
      new ConduitRouteReturnDefinition('vectorSearch', {
        results: [ConduitJson.Required],
      }),
      this.schemaAdmin.vectorSearch.bind(this.schemaAdmin),
    );
    this.routingManager.route(
      {
        path: '/database-type',
        action: ConduitRouteActions.GET,
        description: `Returns the type of the database.`,
      },
      new ConduitRouteReturnDefinition('getDatabaseType', 'String'),
      this.schemaAdmin.getDatabaseType.bind(this.schemaAdmin),
    );
    this.realtimeService.registerAdmin(this.routingManager);
    this.routingManager.registerRoutes();
  }
}

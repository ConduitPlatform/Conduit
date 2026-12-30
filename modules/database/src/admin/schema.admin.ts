import {
  ConduitGrpcSdk,
  ConduitModel,
  ConduitSchema,
  ConduitSchemaOptions,
  Indexable,
  ModelOptionsIndexes,
  ParsedRouterRequest,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import { isEmpty, isEqual, isNil, merge } from 'lodash-es';
import { validatePermissions, validateSchemaInput } from '../utils/utilities.js';
import { SchemaController } from '../controllers/cms/schema.controller.js';
import { CustomEndpointController } from '../controllers/customEndpoints/customEndpoint.controller.js';
import { DatabaseAdapter } from '../adapters/DatabaseAdapter.js';
import { MongooseSchema } from '../adapters/mongoose-adapter/MongooseSchema.js';
import { SequelizeSchema } from '../adapters/sequelize-adapter/SequelizeSchema.js';
import {
  _ConduitSchema,
  ConduitDatabaseSchema,
  DeclaredSchemaExtension,
  ParsedQuery,
} from '../interfaces/index.js';
import { SchemaConverter } from '../utils/SchemaConverter.js';
import {
  assertFilterableFields,
  getFilterableFields,
  keepFilterableFields,
} from '../handlers/cms/listFilters.js';
import { parseSortParam } from '../handlers/utils.js';
import { findSchemaCollision } from '../utils/schemaCollision.js';
import { containsLikePattern } from '../utils/likePattern.js';
import {
  ADMIN_INDEX_CALLER,
  canonicalizeDeclaredIndexFields,
  collectExistingIndexNames,
  collectSchemaIndexFields,
  ensureIndexName,
  resolveIndexName,
} from '../adapters/utils/indexes.js';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';

type ExportedCmsSchema = Pick<
  ConduitDatabaseSchema,
  'name' | 'fields' | 'modelOptions' | 'ownerModule' | 'collectionName'
>;

type ExportedCmsExtension = {
  schemaName: string;
  extension: Omit<DeclaredSchemaExtension, 'ownerModule'>;
};

function withExtensions(
  fields: ConduitModel,
  extensions: DeclaredSchemaExtension[] | undefined,
): ConduitModel {
  return Object.assign({}, fields, ...(extensions ?? []).map(ext => ext.fields));
}

/**
 * Rejects fields that an extension defines in another way. The definition of the extension
 * would win, so the change would have no effect.
 */
function assertNotExtended(
  schemaName: string,
  fields: ConduitModel,
  extensions: DeclaredSchemaExtension[] | undefined,
) {
  for (const extension of extensions ?? []) {
    const field = Object.keys(extension.fields).find(
      name =>
        Object.hasOwn(fields, name) && !isEqual(fields[name], extension.fields[name]),
    );
    if (!field) continue;
    throw new ModuleError({
      ...errors.EXTENSION_FIELD_DUPLICATE,
      message: `Field '${field}' of '${schemaName}' comes from an extension of '${extension.ownerModule}'. Change or remove it there!`,
    });
  }
}

export class SchemaAdmin {
  constructor(
    private readonly grpcSdk: ConduitGrpcSdk,
    private readonly database: DatabaseAdapter<MongooseSchema | SequelizeSchema>,
    private readonly schemaController: SchemaController,
    private readonly customEndpointController: CustomEndpointController,
  ) {}

  async exportSchemas(): Promise<UnparsedRouterResponse> {
    const cmsSchemas: ExportedCmsSchema[] = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findMany(
        { 'modelOptions.conduit.cms.enabled': true },
        {
          select: 'name fields modelOptions ownerModule collectionName',
          sort: {
            updatedAt: 1,
          },
        },
      );
    const cndSchemas: Pick<ConduitDatabaseSchema, 'name' | 'extensions'>[] =
      await this.database.getSchemaModel('_DeclaredSchema').model.findMany(
        {
          $and: [
            { 'modelOptions.conduit.cms': { $exists: false } },
            { 'modelOptions.conduit.permissions.extendable': true },
            { extensions: { $exists: true } },
            {
              $or: [
                { parentSchema: { $exists: false } },
                { parentSchema: { $eq: null } },
                { parentSchema: { $eq: '' } },
              ],
            },
          ],
        },
        {
          select: 'name extensions',
          sort: {
            updatedAt: 1,
          },
        },
      );
    const dbExtensions = cndSchemas.flatMap(schema => {
      const dbExtension = schema.extensions.find(ext => ext.ownerModule === 'database');
      if (!dbExtension) return [];
      const { extensions: _, name: schemaName, ...rest } = schema;
      const { ownerModule: __, ...extension } = dbExtension;
      return { ...rest, schemaName, extension };
    });
    return {
      schemas: cmsSchemas,
      extensions: dbExtensions as ExportedCmsExtension[],
    };
  }

  /** Refuses what cannot be imported before anything is, and tells what will be different. */
  private checkImport(
    schemas: ExportedCmsSchema[],
    models: ConduitDatabaseSchema[],
  ): string {
    const unchangedLists: string[] = [];
    const unusable: string[] = [];
    for (const { name, fields, modelOptions } of schemas) {
      const model = models.find(m => m.name === name);
      if (model?.ownerModule === 'database') {
        assertNotExtended(name, fields, model.extensions);
      }
      if (!modelOptions) {
        // an existing schema keeps its own
        if (model) continue;
        throw new ModuleError({
          ...errors.SCHEMA_OPTIONS_INVALID,
          message: `Cannot import '${name}'. A new schema needs 'modelOptions'!`,
        });
      }
      const filterable = getFilterableFields(modelOptions);
      if (!model) {
        if (!filterable) continue;
        const schema = { fields, modelOptions };
        // an export does not have the extensions, whose fields can be in the list
        const { kept, problems } = keepFilterableFields(schema, filterable);
        assertFilterableFields(schema, kept);
        for (const field of problems.keys()) unusable.push(`'${field}' of '${name}'`);
        continue;
      }
      const existing = getFilterableFields(model.modelOptions);
      const sorted = (list: string[] | null) => list && [...list].sort();
      if (!isEqual(sorted(filterable), sorted(existing))) unchangedLists.push(name);
    }
    const warnings: string[] = [];
    if (unchangedLists.length > 0) {
      const names = unchangedLists.map(name => `'${name}'`).join(', ');
      warnings.push(
        `The import has other filterable fields for ${names}. The options of existing schemas are not changed, so set them with PATCH /database/schemas/:id.`,
      );
    }
    if (unusable.length > 0) {
      warnings.push(
        `The filterable fields leave out ${unusable.join(', ')}, which do not exist or cannot be used. Extensions of CMS schemas are not exported: add them again, then set the filterable fields with PATCH /database/schemas/:id.`,
      );
    }
    return warnings.join(' ');
  }

  private async importSchema(schema: ExportedCmsSchema, model?: ConduitDatabaseSchema) {
    if (model && model.ownerModule !== 'database') {
      throw new ModuleError({
        ...errors.SCHEMA_IMPORT_OWNED,
        message: `Cannot import '${schema.name}'. Schema already owned by a module!`,
      });
    }
    const operation = model ? 'update' : 'create';
    if (!model) {
      this.assertSchemaNameAvailable(schema.name, schema.collectionName);
    }
    const imported = !!(model ?? schema).modelOptions.conduit?.imported;
    const modelOptions = SchemaConverter.getModelOptions({
      cmsSchema: true,
      existingModelOptions: (model ?? schema).modelOptions,
      importedSchema: imported,
    });
    const fields = withExtensions(schema.fields, model?.extensions);
    this.dropStaleFilterableFields(schema.name, fields, modelOptions);
    if (model) await this.assertRelatedSchemasExist({ name: schema.name, fields });
    await this.schemaController.createSchema(
      new ConduitSchema(schema.name, schema.fields, modelOptions, schema.collectionName),
      operation,
      imported,
    );
  }

  async importSchemas(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { schemas, extensions } = call.request.params as {
      schemas: ExportedCmsSchema[];
      extensions?: ExportedCmsExtension[];
    };
    const targetSchemas = [
      ...schemas.map(s => s.name),
      ...(extensions?.map(e => e.schemaName) ?? []),
    ];
    const models: ConduitDatabaseSchema[] = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findMany({ name: { $in: targetSchemas } });
    const warning = this.checkImport(schemas, models);
    for (const schema of schemas) {
      const model = models.find(m => m.name === schema.name);
      await this.importSchema(schema, model);
    }
    for (const ext of extensions ?? []) {
      const model = models.find(m => m.name === ext.schemaName);
      if (!model) {
        throw new ModuleError({
          ...errors.EXTENSION_SCHEMA_MISSING,
          message: `Cannot create an extension for '${ext.schemaName}'. Schema doesn't exist!`,
        });
      }
      await this.database.setSchemaExtension(
        ext.schemaName,
        'database',
        ext.extension.fields,
      );
    }
    if (warning) {
      ConduitGrpcSdk.Logger.warn(warning);
      return `Schemas imported successfully. Warning: ${warning}`;
    }
    return 'Schemas imported successfully';
  }

  async getSchema(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const query: ParsedQuery = {
      _id: call.request.params.id,
    };
    const requestedSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findOne(query);
    if (isNil(requestedSchema)) {
      throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    }
    return requestedSchema;
  }

  async getSchemas(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { search, sort, enabled, owner } = call.request.params;
    const skip = call.request.params?.skip ?? 0;
    const limit = call.request.params?.limit ?? 25;

    const queryArray: Indexable[] = [
      {
        name: { $nin: this.database.systemSchemas },
        $or: [
          { parentSchema: { $exists: false } },
          { parentSchema: { $eq: null } },
          { parentSchema: { $eq: '' } },
        ],
      },
    ];
    if (owner && owner?.length !== 0) {
      queryArray.push({ ownerModule: { $in: owner } });
    }
    if (!isNil(search)) {
      queryArray.push({ name: { $ilike: containsLikePattern(search) } });
    }
    if (!isNil(enabled)) {
      if (enabled) {
        queryArray.push({
          $or: [
            { 'modelOptions.conduit.cms.enabled': enabled },
            { 'modelOptions.conduit.permissions.extendable': enabled },
          ],
        });
      } else if (!enabled && (!owner || owner?.length === 0)) {
        queryArray.push({ 'modelOptions.conduit.cms.enabled': enabled });
      }
    }
    const query: ParsedQuery = { $and: queryArray };
    let parsedSort: { [key: string]: -1 | 1 } | undefined = undefined;
    if (sort) {
      parsedSort = parseSortParam(sort);
    }
    const schemasPromise = this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findMany(query, { skip, limit, sort: parsedSort });
    const documentsCountPromise = this.database
      .getSchemaModel('_DeclaredSchema')
      .model.countDocuments(query);

    const [schemas, count] = await Promise.all([schemasPromise, documentsCountPromise]);

    return { schemas, count };
  }

  async getSchemasExtensions(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { sort } = call.request.params;
    const skip = call.request.params?.skip ?? 0;
    const limit = call.request.params?.limit ?? 25;
    const query = '{}';
    let parsedSort: { [key: string]: -1 | 1 } | undefined = undefined;
    if (sort) {
      parsedSort = parseSortParam(sort);
    }
    const schemaAdapter = this.database.getSchemaModel('_DeclaredSchema');
    const schemasExtensionsPromise = schemaAdapter.model.findMany(query, {
      skip,
      limit,
      select: 'name extensions',
      sort: parsedSort,
    });
    const totalCountPromise = schemaAdapter.model.countDocuments(query);

    const [schemasExtensions, count] = await Promise.all([
      schemasExtensionsPromise,
      totalCountPromise,
    ]).catch(ModuleError.rethrow(errors.SCHEMA_OPERATION_FAILED));
    return { schemasExtensions, count };
  }

  async createSchema(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { name, fields } = call.request.params;
    const existingSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findOne({ name });
    if (existingSchema) {
      throw new ModuleError(errors.SCHEMA_NAME_TAKEN);
    }
    this.assertSchemaNameAvailable(name);
    const modelOptions = SchemaConverter.getModelOptions({
      cmsSchema: true,
      cms: call.request.params.conduitOptions?.cms,
      permissions: call.request.params.conduitOptions?.permissions,
      authorization: call.request.params.conduitOptions?.authorization,
      realtime: call.request.params.conduitOptions?.realtime,
      readPreference: call.request.params.conduitOptions?.readPreference,
      timestamps: call.request.params.timestamps,
    });
    if (
      call.request.params.conduitOptions?.authorization?.enabled &&
      !this.grpcSdk.isAvailable('authorization')
    ) {
      throw new ModuleError(errors.SCHEMA_AUTHORIZATION_UNAVAILABLE);
    }
    validateSchemaInput(name, fields, modelOptions);
    const filterable = getFilterableFields(modelOptions);
    if (filterable) assertFilterableFields({ fields, modelOptions }, filterable);
    await this.schemaController.createSchema(
      new ConduitSchema(name, fields, modelOptions),
    );
    return await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findOne({ name }, { readPreference: 'primary' });
  }

  private assertSchemaNameAvailable(name: string, collectionName?: string) {
    const collision = findSchemaCollision(
      { name, collectionName },
      this.database.registeredSchemas.values(),
      schema => this.database.getCollectionName(schema as ConduitSchema),
    );
    if (collision) {
      throw new ModuleError({
        ...errors.SCHEMA_NAME_TAKEN,
        message: `Schema ${collision.reason} conflicts with existing schema '${collision.with}'`,
      });
    }
  }

  async putSchema(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id, fields } = call.request.params;
    if (isNil(fields) || isEmpty(fields)) {
      throw new ModuleError({
        ...errors.SCHEMA_FIELDS_INVALID,
        message: "Argument 'fields' is required and must be a non-empty object!",
      });
    }
    const requestedSchema = await this.checkRequestedSchema(id);
    assertNotExtended(requestedSchema.name, fields, requestedSchema.extensions);
    requestedSchema.fields = fields;
    const { modelOptions, beforeStore } = this.applySchemaOptionsUpdate(
      call,
      requestedSchema,
    );
    validateSchemaInput(requestedSchema.name, requestedSchema.fields, modelOptions);
    await this.assertRelatedSchemasExist(requestedSchema);

    return this.schemaController.createSchema(
      new ConduitSchema(requestedSchema.name, requestedSchema.fields, modelOptions),
      'update',
      false,
      beforeStore,
    );
  }

  async patchSchema(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { fields, conduitOptions } = call.request.params;
    if (!isNil(fields)) {
      ConduitGrpcSdk.Logger.warn(
        "PATCH /schemas/:id with 'fields' is deprecated and will be removed in a future release. Use PUT /schemas/:id to update schema fields instead.",
      );
      return this.putSchema(call);
    }
    if (isNil(conduitOptions)) {
      throw new ModuleError({
        ...errors.SCHEMA_OPTIONS_INVALID,
        message: "Argument 'conduitOptions' is required!",
      });
    }
    const requestedSchema = await this.checkRequestedSchema(call.request.params.id);
    const { modelOptions, beforeStore } = this.applySchemaOptionsUpdate(
      call,
      requestedSchema,
    );
    validateSchemaInput(requestedSchema.name, undefined, modelOptions);
    await this.assertRelatedSchemasExist(requestedSchema);

    return this.schemaController.createSchema(
      new ConduitSchema(requestedSchema.name, requestedSchema.fields, modelOptions),
      'update',
      false,
      beforeStore,
    );
  }

  /**
   * A change that waits for a related schema would be applied whenever that is created,
   * long after the request failed, and so would the changes queued behind it. They can
   * delete the documents of the schema.
   */
  private async assertRelatedSchemasExist(schema: {
    name: string;
    fields: ConduitModel;
    extensions?: DeclaredSchemaExtension[];
  }) {
    const missing = await this.database.missingRelatedSchemas(
      schema.name,
      withExtensions(schema.fields, schema.extensions),
    );
    if (missing.length === 0) return;
    const names = missing.map(name => `'${name}'`).join(', ');
    throw new ModuleError({
      ...errors.SCHEMA_FIELDS_INVALID,
      message: `Schema '${schema.name}' has a relation to ${names}, which does not exist`,
    });
  }

  /**
   * The new options of a schema. Enabling authorization deletes all its documents, which
   * `beforeStore` does once nothing can refuse the change any more.
   */
  private applySchemaOptionsUpdate(
    call: ParsedRouterRequest,
    requestedSchema: ConduitDatabaseSchema,
  ) {
    const conduitOptions = call.request.params.conduitOptions;
    const sentFilterable = conduitOptions?.cms?.crudOperations?.read?.filterableFields;
    const fields = withExtensions(requestedSchema.fields, requestedSchema.extensions);
    if (!isNil(sentFilterable)) {
      const { modelOptions } = requestedSchema;
      assertFilterableFields({ fields, modelOptions }, sentFilterable);
    }
    const enablesAuthorization =
      !requestedSchema.modelOptions.conduit?.authorization?.enabled &&
      !!conduitOptions?.authorization?.enabled;
    const modelOptions = SchemaConverter.getModelOptions({
      cmsSchema: true,
      cms: conduitOptions?.cms,
      authorization: conduitOptions?.authorization,
      permissions: conduitOptions?.permissions,
      realtime: conduitOptions?.realtime,
      readPreference: conduitOptions?.readPreference,
      existingModelOptions: requestedSchema.modelOptions,
    });
    if (
      conduitOptions?.authorization?.enabled &&
      !this.grpcSdk.isAvailable('authorization')
    ) {
      throw new ModuleError(errors.SCHEMA_AUTHORIZATION_UNAVAILABLE);
    }
    this.dropStaleFilterableFields(requestedSchema.name, fields, modelOptions);
    if (!enablesAuthorization) return { modelOptions };
    // the model as it is now, which knows the columns that the table has
    const { model } = this.database.getSchemaModel(requestedSchema.name);
    return { modelOptions, beforeStore: () => model.deleteMany({}) };
  }

  /**
   * Removes the filterable fields that a change of the fields left without use. The list
   * stays on when it gets empty, so that their filters are refused and not ignored.
   */
  private dropStaleFilterableFields(
    schemaName: string,
    fields: ConduitModel,
    modelOptions: ConduitSchemaOptions,
  ) {
    const filterable = getFilterableFields(modelOptions);
    if (!filterable) return;
    const { kept, problems } = keepFilterableFields({ fields, modelOptions }, filterable);
    for (const [field, problem] of problems) {
      ConduitGrpcSdk.Logger.warn(
        `Clients cannot filter '${schemaName}' by '${field}': it ${problem}`,
      );
    }
    modelOptions.conduit!.cms.crudOperations.read.filterableFields = kept;
  }

  async deleteSchema(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id, deleteData } = call.request.params;
    const requestedSchema = await this.checkRequestedSchema(id);
    // Temp: error out until Admin handles this case
    const endpoints = await this.database
      .getSchemaModel('CustomEndpoints')
      .model.findMany({
        selectedSchema: id,
      });
    if (!isNil(endpoints) && endpoints.length !== 0) {
      throw new ModuleError(errors.SCHEMA_IN_USE_BY_CUSTOM_ENDPOINT);
    }

    const message = await this.database.deleteSchema(
      requestedSchema.name,
      deleteData,
      'database',
    );
    await this.database
      .getSchemaModel('CustomEndpoints')
      .model.deleteMany({ selectedSchema: id });

    this.schemaController.refreshRoutes();
    this.customEndpointController.refreshEndpoints();
    return message;
  }

  async deleteSchemas(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { ids, deleteData } = call.request.params;
    const requestedSchemas = await this.retrieveSchemasByIds(ids);
    for (const schema of requestedSchemas) {
      const endpoints = await this.database
        .getSchemaModel('CustomEndpoints')
        .model.countDocuments({
          selectedSchema: schema._id,
        });
      if (!isNil(endpoints) && endpoints > 0) {
        // Temp: error out until Admin handles this case
        throw new ModuleError(errors.SCHEMA_IN_USE_BY_CUSTOM_ENDPOINT);
      }
      await this.database.deleteSchema(schema.name, deleteData, 'database');
    }

    await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.deleteMany({ _id: { $in: ids } });
    await this.database
      .getSchemaModel('CustomEndpoints')
      .model.deleteMany({ selectedSchema: { $in: ids } });

    this.schemaController.refreshRoutes();
    this.customEndpointController.refreshEndpoints();
    return 'Schemas successfully deleted';
  }

  async toggleSchema(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id } = call.request.params;
    const requestedSchema = await this.checkRequestedSchema(id);
    requestedSchema.modelOptions.conduit.cms.enabled =
      !requestedSchema.modelOptions.conduit.cms.enabled;

    const updatedSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findByIdAndUpdate(requestedSchema._id, requestedSchema);
    if (isNil(updatedSchema)) {
      throw new ModuleError(errors.SCHEMA_TOGGLE_FAILED);
    }
    await this.database
      .getSchemaModel('CustomEndpoints')
      .model.updateMany(
        { selectedSchema: call.request.params.id },
        { enabled: requestedSchema.modelOptions.conduit.cms.enabled },
      );

    if (!requestedSchema.modelOptions.conduit.cms.enabled) {
      this.schemaController.refreshRoutes();
    }
    this.customEndpointController.refreshEndpoints();

    return {
      name: updatedSchema.name,
      enabled: updatedSchema.modelOptions.conduit.cms.enabled,
    };
  }

  async toggleSchemas(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { ids, enabled } = call.request.params;
    await this.retrieveSchemasByIds(ids);
    const updatedSchemas = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.updateMany(
        {
          ownerModule: 'database',
          name: { $nin: this.database.systemSchemas },
          _id: { $in: ids },
        },
        { 'modelOptions.conduit.cms.enabled': enabled },
      );
    if (isNil(updatedSchemas)) {
      throw new ModuleError(errors.SCHEMA_TOGGLE_FAILED);
    }

    await this.database
      .getSchemaModel('CustomEndpoints')
      .model.updateMany({ selectedSchema: { $in: ids } }, { enabled: enabled });

    if (!enabled) {
      this.schemaController.refreshRoutes();
    }
    this.customEndpointController.refreshEndpoints();

    return {
      updatedSchemas,
      enabled,
    };
  }

  async setSchemaExtension(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const requestedSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findOne({ _id: call.request.params.schemaId });
    if (!requestedSchema) {
      throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    }
    const { name } = requestedSchema;
    const { fields } = call.request.params;
    await this.assertRelatedSchemasExist({ name, fields });
    await this.database
      .setSchemaExtension(name, 'database', fields)
      .catch(ModuleError.rethrow(errors.SCHEMA_OPERATION_FAILED));
    return this.database.getSchema(requestedSchema.name);
  }

  async setSchemaPerms(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id, extendable, canCreate, canModify, canDelete } = call.request.params;
    const permissions = {
      ...(extendable !== undefined && { extendable }),
      ...(canCreate !== undefined && { canCreate }),
      ...(canModify !== undefined && { canModify }),
      ...(canDelete !== undefined && { canDelete }),
    };
    validatePermissions(permissions);

    const requestedSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findOne({
        $and: [{ name: { $nin: this.database.systemSchemas } }, { _id: id }],
      });
    if (isNil(requestedSchema)) {
      throw new ModuleError({
        ...errors.SCHEMA_NOT_FOUND,
        message: "Schema does not exist or can't be modified",
      });
    }

    merge(requestedSchema.modelOptions.permissions, permissions);
    const updatedSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findByIdAndUpdate(requestedSchema._id, requestedSchema);
    if (isNil(updatedSchema)) {
      throw new ModuleError(errors.SCHEMA_PERMISSIONS_UPDATE_FAILED);
    }

    return 'Schema permissions updated successfully';
  }

  async getSchemaOwners(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { sort } = call.request.params;
    const modules: string[] = [];
    let parsedSort: { [key: string]: -1 | 1 } | undefined = undefined;
    if (sort) {
      parsedSort = parseSortParam(sort);
    }
    const schemas = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findMany({}, { select: 'ownerModule', sort: parsedSort });
    schemas.forEach((schema: ConduitSchema) => {
      if (!modules.includes(schema.ownerModule)) modules.push(schema.ownerModule);
    });
    return { modules };
  }

  async getIntrospectionStatus(): Promise<UnparsedRouterResponse> {
    let foreignSchemas = Array.from(this.database.foreignSchemaCollections);
    const pendingSchemas = (
      await this.database.getSchemaModel('_PendingSchemas').model.findMany({})
    ).map(
      (schema: { name: string; collectionName?: string }) =>
        schema.collectionName ?? schema.name,
    );
    foreignSchemas = foreignSchemas.filter(foreign => {
      return !pendingSchemas.find((pending: string) => {
        return pending === foreign;
      });
    });
    const importedSchemas: string[] = (
      await this.database
        .getSchemaModel('_DeclaredSchema')
        .model.findMany({ 'modelOptions.conduit.imported': true })
    ).map((schema: ConduitSchema) => schema.collectionName);
    return {
      foreignSchemas,
      foreignSchemaCount: foreignSchemas.length,
      pendingSchemas,
      pendingSchemasCount: pendingSchemas.length,
      importedSchemas,
      importedSchemaCount: importedSchemas.length,
    };
  }

  async introspectDatabase(): Promise<UnparsedRouterResponse> {
    const introspectedSchemas = await this.database.introspectDatabase();
    await Promise.all(
      introspectedSchemas.map(async (schema: ConduitSchema) => {
        if (isEmpty(schema.fields)) return null;
        await this.database.getSchemaModel('_PendingSchemas').model.create(
          JSON.stringify({
            name: schema.name,
            fields: schema.fields,
            modelOptions: schema.modelOptions,
          }),
        );
      }),
    );
    return 'Schemas successfully introspected';
  }

  async getPendingSchema(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const query: ParsedQuery = { _id: call.request.params.id };
    const requestedSchema = await this.database
      .getSchemaModel('_PendingSchemas')
      .model.findOne(query);
    if (isNil(requestedSchema)) {
      throw new ModuleError(errors.PENDING_SCHEMA_NOT_FOUND);
    }
    return requestedSchema;
  }

  async getPendingSchemas(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { search, sort } = call.request.params;
    const skip = call.request.params?.skip ?? 0;
    const limit = call.request.params?.limit ?? 25;
    let query = {};
    if (!isNil(search)) {
      query = { name: { $ilike: containsLikePattern(search) } };
    }
    let parsedSort: { [key: string]: -1 | 1 } | undefined = undefined;
    if (sort) {
      parsedSort = parseSortParam(sort);
    }
    const schemasPromise = this.database
      .getSchemaModel('_PendingSchemas')
      .model.findMany(query, { skip, limit, sort: parsedSort });
    const schemasCountPromise = this.database
      .getSchemaModel('_PendingSchemas')
      .model.countDocuments(query);
    const [schemas, count] = await Promise.all([schemasPromise, schemasCountPromise]);
    return { schemas, count };
  }

  async finalizeSchemas(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const schemas: _ConduitSchema[] = Object.values(call.request.params.schemas); // @dirty-type-cast
    if (schemas.length === 0) {
      // array check is required
      throw new ModuleError({
        ...errors.SCHEMA_IDS_REQUIRED,
        message: 'Argument schemas is required and must be a non-empty array!',
      });
    }
    const schemaNames = schemas.map(schema => schema.name);
    await Promise.all(
      schemas.map(async schema => {
        const importedName = schema.name.startsWith('_')
          ? `imp${schema.name}`
          : `imp_${schema.name}`;

        const modelOptions = SchemaConverter.getModelOptions({
          cmsSchema: true,
          existingModelOptions: schema.modelOptions,
          importedSchema: true,
        });
        const recreatedSchema = new ConduitSchema(
          importedName,
          schema.fields,
          modelOptions,
        );
        if (isNil(recreatedSchema.fields)) return null;
        recreatedSchema.ownerModule = 'database';
        (recreatedSchema as _ConduitSchema).collectionName = // @dirty-type-cast
          this.database.getCollectionName(schema); //keep collection name without prefix
        await this.database.createSchemaFromAdapter(recreatedSchema, true);
      }),
    );
    await this.database
      .getSchemaModel('_PendingSchemas')
      .model.deleteMany({ name: { $in: schemaNames } });
    return `${schemas.length} ${
      schemas.length > 1 ? 'schemas' : 'schema'
    } finalized successfully`;
  }

  async getDbSystemSchemas(): Promise<UnparsedRouterResponse> {
    return {
      databaseSystemSchemas: this.database.systemSchemas,
    };
  }

  async getDatabaseType(): Promise<UnparsedRouterResponse> {
    return this.database.getDatabaseType();
  }

  async getVectorCapabilities(
    call: ParsedRouterRequest,
  ): Promise<UnparsedRouterResponse> {
    return this.database.getVectorCapabilities(call.request.params.schemaName);
  }

  async createVectorIndex(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id, index } = call.request.params;
    const requestedSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findOne({ _id: id });
    if (isNil(requestedSchema)) {
      throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    }
    return this.database.createVectorIndex(requestedSchema.name, index);
  }

  async getVectorIndexes(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const id = call.request.params.id;
    const requestedSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findOne({ _id: id });
    if (isNil(requestedSchema)) {
      throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    }
    return { indexes: await this.database.getVectorIndexes(requestedSchema.name) };
  }

  async deleteVectorIndex(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id, indexName } = call.request.params;
    const requestedSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findOne({ _id: id });
    if (isNil(requestedSchema)) {
      throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    }
    return this.database.deleteVectorIndex(requestedSchema.name, indexName);
  }

  async vectorSearch(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { schemaName } = call.request.params;
    const results = await this.database.vectorSearch({
      schemaName,
      field: call.request.params.field,
      vector: call.request.params.vector,
      indexName: call.request.params.indexName,
      filter: call.request.params.filter,
      limit: call.request.params.limit,
      numCandidates: call.request.params.numCandidates,
      select: call.request.params.select,
      userId: call.request.context.user?._id,
      scope: call.request.params.scope,
      adminOperator: true,
    });
    return { results };
  }

  async createIndexes(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id, indexes } = call.request.params;
    const requestedSchema = await this.findDeclaredSchemaById(id);
    const schemaFields = collectSchemaIndexFields(requestedSchema);
    return await this.database.createIndexes(
      requestedSchema.name,
      (indexes as ModelOptionsIndexes[]).map(index =>
        canonicalizeDeclaredIndexFields(index, schemaFields),
      ),
      ADMIN_INDEX_CALLER,
      { privileged: true },
    );
  }

  async getIndexes(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const requestedSchema = await this.findDeclaredSchemaById(call.request.params.id);
    const indexes = await this.database.getIndexes(requestedSchema.name);
    return { indexes };
  }

  async deleteIndexes(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id, indexNames } = call.request.params;
    const requestedSchema = await this.findDeclaredSchemaById(id);
    if (isNil(indexNames) || indexNames.length === 0) {
      throw new ModuleError({
        ...errors.INDEX_DEFINITION_INVALID,
        message: 'Index names should be a string array',
      });
    }
    return this.database.deleteIndexes(requestedSchema.name, indexNames);
  }

  async exportIndexes(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const skip = call.request.params?.skip ?? 0;
    const limit = call.request.params?.limit ?? 25;
    const query: Indexable = {
      name: { $nin: this.database.systemSchemas },
      $or: [
        { parentSchema: { $exists: false } },
        { parentSchema: { $eq: null } },
        { parentSchema: { $eq: '' } },
      ],
    };
    const schemaAdapter = this.database.getSchemaModel('_DeclaredSchema');
    const [schemas, count] = await Promise.all([
      schemaAdapter.model.findMany(query, {
        skip,
        limit,
        select: 'name',
        sort: { name: 1 },
      }),
      schemaAdapter.model.countDocuments(query),
    ]);
    const indexes: Array<ModelOptionsIndexes & { schemaName: string }> = [];
    for (const schema of schemas) {
      if (!this.database.models[schema.name]) continue;
      let schemaIndexes: ModelOptionsIndexes[];
      try {
        schemaIndexes = await this.database.getIndexes(schema.name);
      } catch (e) {
        ConduitGrpcSdk.Logger.warn(
          `Skipping indexes export for schema '${schema.name}': ${(e as Error).message}`,
        );
        continue;
      }
      if (isNil(schemaIndexes) || isEmpty(schemaIndexes)) continue;
      indexes.push(
        ...schemaIndexes.map(index => ({ ...index, schemaName: schema.name })),
      );
    }
    return { indexes, count };
  }

  async importIndexes(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { indexes } = call.request.params as {
      indexes: Array<ModelOptionsIndexes & { schemaName: string }>;
    };
    if (!Array.isArray(indexes) || indexes.length === 0) {
      throw new ModuleError({
        ...errors.INDEX_DEFINITION_INVALID,
        message: 'indexes must be a non-empty array',
      });
    }
    const bySchema = new Map<string, ModelOptionsIndexes[]>();
    for (const entry of indexes) {
      const { schemaName, ...rest } = entry;
      if (!schemaName) {
        throw new ModuleError({
          ...errors.INDEX_DEFINITION_INVALID,
          message: 'Each imported index needs schemaName',
        });
      }
      const bucket = bySchema.get(schemaName) ?? [];
      bucket.push(rest);
      bySchema.set(schemaName, bucket);
    }
    for (const [schemaName, schemaIndexes] of bySchema) {
      if (!this.database.models[schemaName]) {
        throw new ModuleError({
          ...errors.SCHEMA_NOT_FOUND,
          message: `Requested schema not found: ${schemaName}`,
        });
      }
      const collectionName =
        this.database.models[schemaName].originalSchema.collectionName ?? schemaName;
      const schemaFields = collectSchemaIndexFields(
        this.database.models[schemaName].originalSchema,
      );
      const existing = await this.database.getIndexes(schemaName);
      const existingNames = collectExistingIndexNames(existing);
      const toCreate = schemaIndexes
        .map(index =>
          ensureIndexName(
            canonicalizeDeclaredIndexFields(index, schemaFields),
            collectionName,
          ),
        )
        .filter(index => {
          const name = resolveIndexName(index);
          return !name || !existingNames.has(name);
        });
      if (toCreate.length === 0) continue;
      await this.database.createIndexes(schemaName, toCreate, ADMIN_INDEX_CALLER, {
        privileged: false,
      });
    }
    return 'Indexes imported successfully';
  }

  private async findDeclaredSchemaById(id: string) {
    const requestedSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findOne({ _id: id });
    if (isNil(requestedSchema)) {
      throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    }
    return requestedSchema;
  }

  async checkRequestedSchema(id: string) {
    const requestedSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findOne({
        $and: [{ 'modelOptions.conduit.cms': { $exists: true } }, { _id: id }],
      });
    if (isNil(requestedSchema)) {
      throw new ModuleError(errors.CMS_SCHEMA_NOT_FOUND);
    }
    return requestedSchema;
  }

  private async retrieveSchemasByIds(ids: string[]) {
    if (ids.length === 0) {
      // array check is required
      throw new ModuleError({
        ...errors.SCHEMA_IDS_REQUIRED,
        message: 'Argument ids is required and must be a non-empty array!',
      });
    }

    const requestedSchemas = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findMany({
        $and: [{ 'modelOptions.conduit.cms': { $exists: true } }, { _id: { $in: ids } }],
      });
    if (!requestedSchemas || requestedSchemas.length === 0) {
      throw new ModuleError(errors.SCHEMA_IDS_INVALID);
    }
    return requestedSchemas;
  }
}

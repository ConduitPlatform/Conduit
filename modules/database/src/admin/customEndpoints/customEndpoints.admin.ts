import {
  ConduitGrpcSdk,
  ConduitModel,
  Indexable,
  ParsedRouterRequest,
  Query,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import {
  inputValidation,
  operationValidation,
  paginationAndSortingValidation,
  paramValidation,
  validateAssignments,
} from './utils.js';
import { isNil } from 'lodash-es';
import { CustomEndpointController } from '../../controllers/customEndpoints/customEndpoint.controller.js';
import { DatabaseAdapter } from '../../adapters/DatabaseAdapter.js';
import { MongooseSchema } from '../../adapters/mongoose-adapter/MongooseSchema.js';
import { SequelizeSchema } from '../../adapters/sequelize-adapter/SequelizeSchema.js';
import { containsLikePattern } from '../../utils/likePattern.js';
import {
  ConduitPermissions,
  ICustomEndpoint,
  IDeclaredSchema,
} from '../../interfaces/index.js';
import { OperationsEnum } from '../../enums/index.js';
import { parseSortParam } from '../../handlers/utils.js';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';

export class CustomEndpointsAdmin {
  constructor(
    private readonly grpcSdk: ConduitGrpcSdk,
    private readonly database: DatabaseAdapter<MongooseSchema | SequelizeSchema>,
    private readonly customEndpointController: CustomEndpointController,
  ) {}

  async exportCustomEndpoints(): Promise<UnparsedRouterResponse> {
    const endpoints = await this.database
      .getSchemaModel('CustomEndpoints')
      .model.findMany({})
      .then(r =>
        r.map((obj: any) => {
          delete obj._id;
          delete obj.selectedSchema;
          delete obj.createdAt;
          delete obj.updatedAt;
          delete obj.__v;
          return obj;
        }),
      );
    return { endpoints };
  }

  async importCustomEndpoints(
    call: ParsedRouterRequest,
  ): Promise<UnparsedRouterResponse> {
    for (const endpoint of call.request.params.endpoints) {
      await this.storeImportedEndpoint(endpoint);
    }
    this.customEndpointController.refreshEndpoints();
    return 'Custom endpoints imported successfully';
  }

  /** Stores one endpoint of an import. The caller refreshes the routes afterwards. */
  async storeImportedEndpoint(endpoint: any): Promise<'created' | 'updated'> {
    const { schemaId, fields, compiledFields } = await this.getAccessibleSchemaFields(
      endpoint.operation,
      undefined,
      endpoint.selectedSchemaName,
    );
    await this.assertAuthenticationAllowedForSchema(
      endpoint.authentication,
      schemaId,
      endpoint.selectedSchemaName,
    );
    let error = paramValidation(endpoint);
    if (error !== true) {
      throw new ModuleError({
        ...errors.CUSTOM_ENDPOINT_INVALID,
        message: error as string,
      });
    }
    error = operationValidation(endpoint.operation, endpoint.query, endpoint.assignments);
    if (error !== true) {
      throw new ModuleError({
        ...errors.CUSTOM_ENDPOINT_INVALID,
        message: error as string,
      });
    }
    error = inputValidation(endpoint.operation, endpoint.inputs);
    if (error !== true) {
      throw new ModuleError({
        ...errors.CUSTOM_ENDPOINT_INPUT_INVALID,
        message: error as string,
      });
    }
    endpoint.selectedSchema = schemaId;
    error = paginationAndSortingValidation(
      endpoint.operation,
      endpoint,
      compiledFields,
      null,
    );
    if (error !== true) {
      throw new ModuleError({
        ...errors.CUSTOM_ENDPOINT_INVALID,
        message: error as string,
      });
    }
    if (
      [OperationsEnum.POST, OperationsEnum.PUT, OperationsEnum.PATCH].includes(
        endpoint.operation,
      )
    ) {
      validateAssignments(
        endpoint.assignments,
        fields,
        endpoint.inputs,
        endpoint.operation,
      );
    }
    const existing = await this.database
      .getSchemaModel('CustomEndpoints')
      .model.findOne({ name: endpoint.name });
    if (!isNil(existing)) {
      await this.database
        .getSchemaModel('CustomEndpoints')
        .model.deleteOne({ _id: existing._id });
    }
    const customEndpoint = await this.database
      .getSchemaModel('CustomEndpoints')
      .model.create(endpoint);
    if (isNil(customEndpoint)) {
      throw new ModuleError(errors.CUSTOM_ENDPOINT_OPERATION_FAILED);
    }
    return isNil(existing) ? 'created' : 'updated';
  }

  async getCustomEndpoints(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { schemaName, sort } = call.request.params;
    const skip = call.request.params?.skip ?? 0;
    const limit = call.request.params?.limit ?? 25;
    let query: Query<Indexable> = {};
    if (!isNil(call.request.params.search)) {
      query = { name: { $ilike: containsLikePattern(call.request.params.search) } };
    }
    if (!isNil(call.request.params.operation)) {
      query = {
        ...query,
        ...{
          operation: call.request.params.operation,
        },
      };
    }
    if (schemaName && schemaName.length !== 0) {
      query = {
        $and: [query, { selectedSchemaName: { $in: schemaName } }],
      };
    }
    let parsedSort: { [key: string]: -1 | 1 } | undefined = undefined;
    if (sort) {
      parsedSort = parseSortParam(sort);
    }
    const customEndpoints = await this.database
      .getSchemaModel('CustomEndpoints')
      .model.findMany(query, { skip, limit, sort: parsedSort });
    const count: number = await this.database
      .getSchemaModel('CustomEndpoints')
      .model.countDocuments(query);

    return { customEndpoints, count };
  }

  async getCustomEndpoint(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const customEndpoint = await this.database
      .getSchemaModel('CustomEndpoints')
      .model.findOne({ _id: call.request.params.id });
    if (isNil(customEndpoint)) {
      throw new ModuleError(errors.CUSTOM_ENDPOINT_NOT_FOUND);
    }
    return customEndpoint;
  }

  async createCustomEndpoint(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const {
      name,
      operation,
      selectedSchema, // if changed, update utils.selectedSchemaValidation() throw message
      selectedSchemaName, // ^
      inputs,
      query,
      authentication,
      assignments,
    } = call.request.params;

    const customEndpointExists = await this.database
      .getSchemaModel('CustomEndpoints')
      .model.findOne({ name });
    if (customEndpointExists) {
      throw new ModuleError({
        ...errors.CUSTOM_ENDPOINT_EXISTS,
        message: `${name} custom endpoint already exists`,
      });
    }
    const { schemaId, schemaName, fields, compiledFields } =
      await this.getAccessibleSchemaFields(operation, selectedSchema, selectedSchemaName);
    await this.assertAuthenticationAllowedForSchema(authentication, schemaId, schemaName);
    let error = paramValidation(call.request.params);
    if (error !== true) {
      throw new ModuleError({
        ...errors.CUSTOM_ENDPOINT_INVALID,
        message: error as string,
      });
    }
    error = operationValidation(operation, query, assignments);
    if (error !== true) {
      throw new ModuleError({
        ...errors.CUSTOM_ENDPOINT_INVALID,
        message: error as string,
      });
    }
    error = inputValidation(operation, inputs);
    if (error !== true) {
      throw new ModuleError({
        ...errors.CUSTOM_ENDPOINT_INPUT_INVALID,
        message: error as string,
      });
    }

    const endpoint = {
      name,
      operation,
      selectedSchema: schemaId,
      selectedSchemaName: schemaName,
      inputs,
      authentication,
      paginated: false,
      sorted: false,
      returns: schemaName,
      query: null,
      assignments: null,
    };
    error = paginationAndSortingValidation(
      operation,
      call.request.params as ICustomEndpoint,
      compiledFields,
      endpoint,
    );
    if (error !== true) {
      throw new ModuleError({
        ...errors.CUSTOM_ENDPOINT_INVALID,
        message: error as string,
      });
    }

    if (
      operation === OperationsEnum.POST ||
      operation === OperationsEnum.PUT ||
      operation === OperationsEnum.PATCH
    ) {
      validateAssignments(assignments, fields, inputs, operation);
      endpoint.assignments = assignments;
    }

    const customEndpoint = await this.database
      .getSchemaModel('CustomEndpoints')
      .model.create(endpoint);
    if (isNil(customEndpoint)) {
      throw new ModuleError(errors.CUSTOM_ENDPOINT_OPERATION_FAILED);
    }
    this.customEndpointController.refreshEndpoints();
    return customEndpoint;
  }

  async patchCustomEndpoint(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id, selectedSchema, selectedSchemaName, query, inputs, assignments } =
      call.request.params;
    if (isNil(selectedSchema) && isNil(selectedSchemaName)) {
      throw new ModuleError({
        ...errors.CUSTOM_ENDPOINT_INVALID,
        message: 'Either selectedSchema or selectedSchemaName must be specified',
      });
    }
    const found = await this.database
      .getSchemaModel('CustomEndpoints')
      .model.findOne({ _id: id });
    if (isNil(found)) {
      throw new ModuleError(errors.CUSTOM_ENDPOINT_NOT_FOUND);
    }
    const operation = found.operation;

    const { schemaName, fields, compiledFields } = await this.getAccessibleSchemaFields(
      operation,
      selectedSchema,
      selectedSchemaName,
    );

    let error = operationValidation(operation, query, assignments);
    if (error !== true) {
      throw new ModuleError({
        ...errors.CUSTOM_ENDPOINT_INVALID,
        message: error as string,
      });
    }
    error = inputValidation(inputs);
    if (error !== true) {
      throw new ModuleError({
        ...errors.CUSTOM_ENDPOINT_INPUT_INVALID,
        message: error as string,
      });
    }
    error = paginationAndSortingValidation(
      operation,
      call.request.params as ICustomEndpoint,
      compiledFields,
      null,
    );
    if (error !== true) {
      throw new ModuleError({
        ...errors.CUSTOM_ENDPOINT_INVALID,
        message: error as string,
      });
    }

    if (
      operation === OperationsEnum.POST ||
      operation === OperationsEnum.PUT ||
      operation === OperationsEnum.PATCH
    ) {
      validateAssignments(assignments, fields, inputs, operation);
    }

    delete call.request.params.id;
    delete call.request.params.name;
    Object.keys(call.request.params).forEach(key => {
      // TODO: "Bugs are Welcome", we should clean this up
      found[key] = call.request.params[key];
    });
    found.returns = schemaName;
    found.selectedSchemaName = schemaName;

    await this.assertAuthenticationAllowedForSchema(
      found.authentication,
      found.selectedSchema?.toString?.() ?? String(found.selectedSchema),
      found.selectedSchemaName,
    );

    const customEndpoint = await this.database
      .getSchemaModel('CustomEndpoints')
      .model.findByIdAndUpdate(found._id, found)
      .catch(ModuleError.rethrow(errors.CUSTOM_ENDPOINT_OPERATION_FAILED));
    if (isNil(customEndpoint)) {
      throw new ModuleError(errors.CUSTOM_ENDPOINT_OPERATION_FAILED);
    }

    this.customEndpointController.refreshEndpoints();
    return customEndpoint;
  }

  async deleteCustomEndpoint(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    if (call.request.params.id.length === 0) {
      throw new ModuleError({
        ...errors.CUSTOM_ENDPOINT_INVALID,
        message: 'id must not be empty',
      });
    }
    const customEndpoint = await this.database
      .getSchemaModel('CustomEndpoints')
      .model.findOne({ _id: call.request.params.id });
    if (isNil(customEndpoint)) {
      throw new ModuleError(errors.CUSTOM_ENDPOINT_NOT_FOUND);
    }
    await this.database
      .getSchemaModel('CustomEndpoints')
      .model.deleteOne({ _id: call.request.params.id })
      .catch(ModuleError.rethrow(errors.CUSTOM_ENDPOINT_OPERATION_FAILED));
    this.customEndpointController.refreshEndpoints();
    ConduitGrpcSdk.Metrics?.decrement('custom_endpoints_total');
    return 'Custom Endpoint deleted';
  }

  async getSchemasWithCustomEndpoints(
    call: ParsedRouterRequest,
  ): Promise<UnparsedRouterResponse> {
    // No default page: the response lists schemas, not endpoints, and carries no count,
    // so a caller could not tell that a default page had cut the list short.
    const { sort, skip, limit } = call.request.params;
    const schemaIds: string[] = [];
    const schemaNames: string[] = [];
    let parsedSort: { [key: string]: -1 | 1 } | undefined = undefined;
    if (sort) {
      parsedSort = parseSortParam(sort);
    }
    const customEndpoints = await this.database
      .getSchemaModel('CustomEndpoints')
      .model.findMany(
        {},
        { skip, limit, select: 'selectedSchema selectedSchemaName', sort: parsedSort },
      );
    customEndpoints.forEach((endpoint: Indexable) => {
      if (!schemaIds.includes(endpoint.selectedSchema.toString())) {
        schemaIds.push(endpoint.selectedSchema.toString());
        schemaNames.push(endpoint.selectedSchemaName);
      }
    });
    const schemas: { id: string; name: string }[] = [];
    for (let i = 0; i < schemaIds.length; i++) {
      schemas.push({
        id: schemaIds[i],
        name: schemaNames[i],
      });
    }
    return { schemas };
  }

  async schemaDetailsForOperation(
    call: ParsedRouterRequest,
  ): Promise<UnparsedRouterResponse> {
    const { schemaId, operation } = call.request.params;
    const { schemaName, fields: accessibleFields } = await this.getAccessibleSchemaFields(
      operation,
      schemaId,
    );
    return { schemaId, schemaName, accessibleFields };
  }

  private async getAccessibleSchemaFields(
    operation: number,
    schemaId?: string,
    schemaName?: string,
  ): Promise<{
    schemaId: string;
    schemaName: string;
    fields: ConduitModel;
    compiledFields: ConduitModel;
  }> {
    if (!schemaId && !schemaName) {
      throw new ModuleError({
        ...errors.CUSTOM_ENDPOINT_INVALID,
        message: 'Specify schema id or name',
      });
    }
    const schema: IDeclaredSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findOne({
        $and: [
          { name: { $nin: this.database.systemSchemas } },
          schemaId ? { _id: schemaId } : { name: schemaName },
        ],
      });
    if (!schema) {
      throw new ModuleError({
        ...errors.CMS_SCHEMA_NOT_FOUND,
        message: `Schema '${schemaName ?? schemaId}' does not exist or can't be used by CMS`,
      });
    }
    schemaId = schema._id.toString();
    schemaName = schema.name;
    const perms = this.checkFieldAccessibility(operation, schema);
    if (operation === OperationsEnum.GET) {
      return {
        schemaId,
        schemaName,
        fields: schema.compiledFields,
        compiledFields: schema.compiledFields,
      };
    } else if (operation === OperationsEnum.POST) {
      const fields = perms.canCreate ? schema.compiledFields : {};
      return { schemaId, schemaName, fields, compiledFields: schema.compiledFields };
    } else if ([OperationsEnum.PATCH, OperationsEnum.PUT].includes(operation)) {
      const fields = this.getFieldsForModifyOperation(perms, schema);
      return { schemaId, schemaName, fields, compiledFields: schema.compiledFields };
    } else if (operation === OperationsEnum.DELETE) {
      const fields = perms.canDelete ? schema.compiledFields : {};
      return { schemaId, schemaName, fields, compiledFields: schema.compiledFields };
    } else {
      throw new ModuleError({
        ...errors.CUSTOM_ENDPOINT_INVALID,
        message: 'Unknown Operation',
      });
    }
  }

  private checkFieldAccessibility(operation: number, schema: IDeclaredSchema) {
    const perms = schema.modelOptions.conduit?.permissions!;
    if (!perms && operation !== OperationsEnum.GET) {
      // This is almost certainly never undefined, but adding this just in case... // TODO: Remove after type cleanup
      const error = `Schema '${schema.name}' does not define any permissions! Can't create non-GET custom endpoint!`;
      ConduitGrpcSdk.Logger.error(error);
      throw new ModuleError({ ...errors.CUSTOM_ENDPOINT_NOT_ALLOWED, message: error });
    }
    return perms;
  }

  private getFieldsForModifyOperation(
    perms: ConduitPermissions,
    schema: IDeclaredSchema,
  ): ConduitModel {
    const canModify = this.checkCanModify(perms);
    return canModify === 'Everything'
      ? schema.compiledFields
      : canModify === 'ExtensionOnly'
        ? perms.extendable
          ? (schema.extensions.find(ext => ext.ownerModule === 'database')?.fields ?? {})
          : {}
        : {};
  }

  private checkCanModify(perms: ConduitPermissions | undefined) {
    if (perms?.canModify === 'Everything' || perms?.canModify === 'ExtensionOnly') {
      return perms.canModify;
    } else {
      return null;
    }
  }

  private async assertAuthenticationAllowedForSchema(
    authentication: boolean | undefined,
    schemaId: string,
    schemaName: string,
  ): Promise<void> {
    if (authentication !== false) {
      return;
    }
    const schema = await this.findDeclaredSchemaForCustomEndpoint(schemaId, schemaName);
    if (schema?.modelOptions?.conduit?.authorization?.enabled) {
      throw new ModuleError(errors.CUSTOM_ENDPOINT_AUTH_REQUIRED);
    }
  }

  private async findDeclaredSchemaForCustomEndpoint(
    schemaId: string,
    schemaName: string,
  ): Promise<IDeclaredSchema | null> {
    return await this.database.getSchemaModel('_DeclaredSchema').model.findOne({
      $and: [
        { name: { $nin: this.database.systemSchemas } },
        schemaId ? { _id: schemaId } : { name: schemaName },
      ],
    });
  }
}

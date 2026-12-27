import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteReturnDefinition,
  ParsedRouterRequest,
  Query,
  TYPE,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import {
  ConduitBoolean,
  ConduitJson,
  ConduitNumber,
  ConduitString,
  GrpcServer,
  ModuleError,
  RoutingManager,
} from '@conduitplatform/module-tools';
import { isEmpty, isEqual, isNil } from 'lodash-es';
import { errors } from '../errors.js';
import { FunctionExecutions, Functions } from '../models/index.js';
import { assertKnownTypes } from '../controllers/definition.utils.js';
import { FunctionController } from '../controllers/function.controller.js';
import { CronQueueController } from '../controllers/cronQueue.controller.js';
import { compileUserFunctionScript } from '../sandbox/functionSandbox.js';
import {
  getRepeatableCronJobId,
  normalizeCronInputs,
  parseCronJobFunctionId,
} from '../controllers/cron.utils.js';

import escapeStringRegexp from 'escape-string-regexp';

export class AdminHandlers {
  private readonly routingManager: RoutingManager;

  constructor(
    private readonly server: GrpcServer,
    private readonly grpcSdk: ConduitGrpcSdk,
    private readonly functionsController: FunctionController,
  ) {
    this.routingManager = new RoutingManager(this.grpcSdk.admin, this.server);
    this.registerAdminRoutes();
  }

  async uploadFunction(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { name, functionType, functionCode, inputs, returns, timeout } =
      call.request.params;
    const func = await Functions.getInstance().findOne({ name: name });
    if (!isNil(func)) {
      throw new ModuleError(errors.FUNCTION_ALREADY_EXISTS);
    }
    try {
      compileUserFunctionScript(functionCode);
    } catch (e) {
      throw ModuleError.from(e, errors.FUNCTION_CODE_INVALID);
    }
    await this.assertKnownTypes(functionType, { inputs, returns });
    let normalizedInputs = inputs;
    if (functionType === 'cron') {
      normalizedInputs = normalizeCronInputs(inputs);
    }
    const query = {
      name,
      functionType,
      functionCode,
      inputs: normalizedInputs,
      returns,
      timeout: timeout ?? 180000,
    };
    const functionEndpoint = await Functions.getInstance().create(query);
    this.functionsController.refreshEndpoints();
    return functionEndpoint;
  }

  async deleteFunction(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id } = call.request.params;
    if (isEmpty(id) || isNil(id)) {
      throw new ModuleError(errors.FUNCTION_ID_INVALID);
    }
    const func = await Functions.getInstance().findOne({ _id: id });
    if (isNil(func)) {
      throw new ModuleError(errors.FUNCTION_NOT_FOUND);
    }
    await Functions.getInstance().deleteOne({ _id: id });
    this.functionsController.refreshEndpoints();
    return 'Deleted';
  }

  async deleteFunctions(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { ids } = call.request.params;
    if (isEmpty(ids) || isNil(ids)) {
      throw new ModuleError(errors.FUNCTION_ID_INVALID);
    }
    const func = await Functions.getInstance().findMany({ _id: { $in: ids } });
    if (isNil(func) || isEmpty(func) || func.length !== ids.length) {
      throw new ModuleError(
        errors.FUNCTION_NOT_FOUND,
        'One or more functions do not exist',
      );
    }
    await Functions.getInstance().deleteMany({ _id: { $in: ids } });
    this.functionsController.refreshEndpoints();
    return 'Deleted';
  }

  async listFunctions(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { sort, search } = call.request.params;
    const skip = call.request.params?.skip ?? 0;
    const limit = call.request.params?.limit ?? 25;
    let query: Query<Functions> = {};
    if (!isNil(search)) {
      if (call.request.params.search.match(/^[a-fA-F\d]{24}$/)) {
        query = { _id: call.request.params.search };
      } else {
        const identifier = escapeStringRegexp(call.request.params.search);
        query = { name: { $regex: `.*${identifier}.*`, $options: 'i' } };
      }
    }
    const functions = await Functions.getInstance().findMany(query, {
      skip,
      limit,
      sort,
    });
    const count = await Functions.getInstance().countDocuments(query);
    return { functions, count };
  }

  async getFunction(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id } = call.request.params;
    const func = await Functions.getInstance().findOne({ _id: id });
    if (isNil(func)) {
      throw new ModuleError(errors.FUNCTION_NOT_FOUND);
    }
    return func;
  }

  async updateFunction(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id, name, functionCode, inputs, returns, timeout } = call.request.params;
    const func = await Functions.getInstance().findOne({ _id: id });
    if (isNil(func)) {
      throw new ModuleError(errors.FUNCTION_NOT_FOUND);
    }
    // what is stored already can still be saved with other changes
    await this.assertKnownTypes(func.functionType, {
      inputs: isEqual(inputs, func.inputs) ? undefined : inputs,
      returns: isEqual(returns, func.returns) ? undefined : returns,
    });
    const query = {
      name: name ?? func.name,
      functionCode: functionCode ?? func.functionCode,
      inputs: inputs ?? func.inputs,
      returns: returns ?? func.returns,
      timeout: timeout ?? func.timeout,
    };
    if (func.functionType === 'cron') {
      query.inputs = normalizeCronInputs(query.inputs);
    }
    try {
      compileUserFunctionScript(query.functionCode);
    } catch (e) {
      throw ModuleError.from(e, errors.FUNCTION_CODE_INVALID);
    }
    await Functions.getInstance().findByIdAndUpdate(func._id, query);
    this.functionsController.refreshEndpoints();
    return { updated: true };
  }

  async listCronJobs(): Promise<UnparsedRouterResponse> {
    try {
      const repeatables = await CronQueueController.getInstance(
        this.grpcSdk,
      ).listRepeatableJobs();
      const functionIds = [
        ...new Set(
          repeatables
            .map(job => parseCronJobFunctionId(getRepeatableCronJobId(job)))
            .filter((id): id is string => id !== undefined),
        ),
      ];
      type FunctionName = Pick<Functions, '_id' | 'name'>;
      const named: FunctionName[] =
        functionIds.length > 0
          ? await Functions.getInstance().findMany(
              { _id: { $in: functionIds } },
              { select: '_id name' },
            )
          : [];
      const nameById = new Map(named.map(func => [func._id, func.name]));
      const jobs = repeatables.map(job => {
        const cronJobId = getRepeatableCronJobId(job);
        const functionId = parseCronJobFunctionId(cronJobId);
        return {
          id: cronJobId ?? job.id ?? null,
          key: job.key,
          name: job.name,
          pattern: job.pattern ?? null,
          tz: job.tz ?? null,
          next: job.next ?? null,
          functionId: functionId ?? null,
          functionName: functionId ? (nameById.get(functionId) ?? null) : null,
        };
      });
      return { jobs, count: jobs.length };
    } catch (err) {
      ConduitGrpcSdk.Logger.error(`Failed to list cron jobs: ${(err as Error).message}`);
      return { jobs: [], count: 0 };
    }
  }

  async getFunctionsExecutions(
    call: ParsedRouterRequest,
  ): Promise<UnparsedRouterResponse> {
    const { sort } = call.request.params;
    const skip = call.request.params?.skip ?? 0;
    const limit = call.request.params?.limit ?? 25;

    const functionsExecutions = await FunctionExecutions.getInstance().findMany(
      {},
      { skip, limit, sort },
    );
    const count = await FunctionExecutions.getInstance().countDocuments({});
    return { functionsExecutions, count };
  }

  async getFunctionExecutions(
    call: ParsedRouterRequest,
  ): Promise<UnparsedRouterResponse> {
    const { functionId } = call.request.urlParams as {
      functionId: string;
    };
    const { success } = call.request.queryParams as { success: boolean };
    const functionExecutions = await FunctionExecutions.getInstance().findMany({
      serverlessFunction: functionId,
      success: success,
    });
    const count = await FunctionExecutions.getInstance().countDocuments({
      serverlessFunction: functionId,
      success: success,
    });
    return { functionExecutions, count };
  }

  /** Only requests and webhooks have a route that needs the types. */
  private async assertKnownTypes(
    functionType: string,
    definition: Pick<Partial<Functions>, 'inputs' | 'returns'>,
  ) {
    if (functionType !== 'request' && functionType !== 'webhook') return;
    await assertKnownTypes(definition, async () =>
      (await this.grpcSdk.database!.getSchemas()).map(schema => schema.name),
    );
  }

  private registerAdminRoutes() {
    this.routingManager.clear();
    this.routingManager.route(
      {
        path: '/upload',
        action: ConduitRouteActions.POST,
        description: 'Upload a function',
        errors: [
          errors.FUNCTION_ALREADY_EXISTS,
          errors.FUNCTION_CODE_INVALID,
          errors.FUNCTION_TYPE_UNKNOWN,
          errors.CRON_PATTERN_REQUIRED,
          errors.CRON_PATTERN_INVALID,
          errors.CRON_TIMEZONE_INVALID,
        ],
        bodyParams: {
          name: ConduitString.Required,
          functionCode: ConduitString.Required,
          functionType: ConduitString.Required,
          inputs: ConduitJson.Optional,
          returns: ConduitJson.Optional,
          timeout: ConduitNumber.Optional,
        },
      },
      new ConduitRouteReturnDefinition(Functions.name),
      this.uploadFunction.bind(this),
    );
    this.routingManager.route(
      {
        path: '/',
        action: ConduitRouteActions.DELETE,
        description: 'Deletes multiple functions',
        errors: [errors.FUNCTION_ID_INVALID, errors.FUNCTION_NOT_FOUND],
        queryParams: {
          ids: { type: [TYPE.String], required: true },
        },
      },
      new ConduitRouteReturnDefinition('DeleteFunctions', 'String'),
      this.deleteFunctions.bind(this),
    );
    this.routingManager.route(
      {
        path: '/:id',
        action: ConduitRouteActions.DELETE,
        description: 'Delete a function',
        errors: [errors.FUNCTION_ID_INVALID, errors.FUNCTION_NOT_FOUND],
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
      },
      new ConduitRouteReturnDefinition('DeleteFunction', 'String'),
      this.deleteFunction.bind(this),
    );

    this.routingManager.route(
      {
        path: '/',
        action: ConduitRouteActions.GET,
        description: 'List all functions',
        queryParams: {
          search: ConduitString.Optional,
          skip: ConduitNumber.Optional,
          limit: ConduitNumber.Optional,
          sort: ConduitString.Optional,
        },
      },
      new ConduitRouteReturnDefinition('ListFunctions', {
        functions: [Functions.getInstance().fields],
        count: ConduitNumber.Required,
      }),
      this.listFunctions.bind(this),
    );
    this.routingManager.route(
      {
        path: '/:id',
        action: ConduitRouteActions.GET,
        description: 'Get a function',
        errors: [errors.FUNCTION_NOT_FOUND],
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
      },
      new ConduitRouteReturnDefinition('GetFunction', 'String'),
      this.getFunction.bind(this),
    );
    this.routingManager.route(
      {
        path: '/list/cron-jobs',
        action: ConduitRouteActions.GET,
        description: 'List Redis cron scheduler jobs',
      },
      new ConduitRouteReturnDefinition('ListCronJobs', {
        jobs: [
          {
            id: TYPE.String,
            key: TYPE.String,
            name: TYPE.String,
            pattern: TYPE.String,
            tz: TYPE.String,
            next: TYPE.Number,
            functionId: TYPE.String,
            functionName: TYPE.String,
          },
        ],
        count: ConduitNumber.Required,
      }),
      this.listCronJobs.bind(this),
    );
    this.routingManager.route(
      {
        path: '/list/executions',
        action: ConduitRouteActions.GET,
        description: 'List all functions executions',
        queryParams: {
          skip: ConduitNumber.Optional,
          limit: ConduitNumber.Optional,
          sort: ConduitString.Optional,
        },
      },
      new ConduitRouteReturnDefinition('ListFunctionsExecutions', {
        functionsExecutions: [FunctionExecutions.name],
        count: ConduitNumber.Required,
      }),
      this.getFunctionsExecutions.bind(this),
    );
    this.routingManager.route(
      {
        path: '/executions/:functionId',
        action: ConduitRouteActions.GET,
        description: 'Get function executions for specific function',
        urlParams: {
          functionId: { type: TYPE.ObjectId, required: true },
        },
        queryParams: {
          success: ConduitBoolean.Optional,
        },
      },
      new ConduitRouteReturnDefinition('GetFunctionExecutions', {
        functionsExecutions: [FunctionExecutions.name],
        count: ConduitNumber.Required,
      }),
      this.getFunctionExecutions.bind(this),
    );
    this.routingManager.route(
      {
        path: '/:id',
        action: ConduitRouteActions.PATCH,
        description: 'Update a function',
        errors: [
          errors.FUNCTION_NOT_FOUND,
          errors.FUNCTION_CODE_INVALID,
          errors.FUNCTION_TYPE_UNKNOWN,
          errors.CRON_PATTERN_REQUIRED,
          errors.CRON_PATTERN_INVALID,
          errors.CRON_TIMEZONE_INVALID,
        ],
        urlParams: {
          id: { type: TYPE.String, required: true },
        },
        bodyParams: {
          name: ConduitString.Optional,
          functionCode: ConduitString.Optional,
          inputs: ConduitJson.Optional,
          returns: ConduitJson.Optional,
          timeout: ConduitNumber.Optional,
        },
      },
      new ConduitRouteReturnDefinition('UpdateFunction', 'String'),
      this.updateFunction.bind(this),
    );
    this.routingManager.registerRoutes();
  }
}

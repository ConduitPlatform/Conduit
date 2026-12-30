import {
  Indexable,
  ParsedRouterRequest,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import { constructAssignment, constructQuery, validateInputs } from './utils.js';
import { assertSortableFields, constructSortObj } from '../utils.js';
import { clampClientPage } from '../cms/pagination.js';
import {
  assertClientPopulate,
  getSortableFields,
  withoutHiddenFields,
} from '../cms/utils.js';
import { Doc, ICustomEndpoint, PopulatedCustomEndpoint } from '../../interfaces/index.js';
import { isNil } from 'lodash-es';
import { DatabaseAdapter } from '../../adapters/DatabaseAdapter.js';
import { MongooseSchema } from '../../adapters/mongoose-adapter/MongooseSchema.js';
import { SequelizeSchema } from '../../adapters/sequelize-adapter/SequelizeSchema.js';
import { OperationsEnum } from '../../enums/index.js';
import { ModuleError } from '@conduitplatform/module-tools';
import { rethrowDatabaseError } from '../../utils/databaseErrors.js';
import { errors } from '../../errors.js';
import { ResponseCollector } from '../../adapters/utils/responseSize.js';

export class CustomEndpointHandler {
  private static routeControllers: Indexable = {};

  constructor(
    private readonly database: DatabaseAdapter<MongooseSchema | SequelizeSchema>,
  ) {}

  static addNewCustomOperationControl(
    endpoint: ICustomEndpoint | PopulatedCustomEndpoint,
  ) {
    CustomEndpointHandler.routeControllers[endpoint.name] = endpoint;
  }

  entryPoint(
    call: ParsedRouterRequest,
    endpointName: string,
  ): Promise<UnparsedRouterResponse> {
    const endpoint: ICustomEndpoint =
      CustomEndpointHandler.routeControllers[endpointName];
    if (!endpoint) {
      throw new ModuleError(errors.CUSTOM_ENDPOINT_NOT_FOUND, endpointName);
    }
    const params = call.request.params;
    const scope = call.request.queryParams.scope;
    let searchQuery: Indexable = {};
    let createString = '';

    validateInputs(endpoint.inputs, params);

    if (endpoint.operation !== OperationsEnum.POST) {
      searchQuery = constructQuery(endpoint.query, {
        inputs: endpoint.inputs,
        params: params,
        context: call.request.context,
      });
    }

    if (
      endpoint.operation === OperationsEnum.POST ||
      endpoint.operation === OperationsEnum.PUT ||
      endpoint.operation === OperationsEnum.PATCH
    ) {
      endpoint.assignments!.forEach(
        (r: {
          schemaField: string;
          action: number;
          assignmentField: { type: string; value: any };
        }) => {
          if (r.assignmentField.type === 'Input') {
            if (isNil(params[r.assignmentField.value])) {
              const res = endpoint.inputs.filter(input => {
                return input.name === r.assignmentField.value && input.optional;
              });
              if (res && res.length > 0) {
                return;
              }
              throw new ModuleError({
                ...errors.CUSTOM_ENDPOINT_INPUT_MISSING,
                message: `Field ${r.assignmentField.value} is missing from input`,
              });
            }
            createString += constructAssignment(
              r.schemaField,
              r.action,
              JSON.stringify(params[r.assignmentField.value]),
            );
            createString += ',';
          } else if (r.assignmentField.type === 'Context') {
            if (isNil(call.request.context)) {
              throw new ModuleError({
                ...errors.CUSTOM_ENDPOINT_CONTEXT_MISSING,
                message: `Field ${r.assignmentField.value} is missing from context`,
              });
            }
            let context = call.request.context;
            for (const key of r.assignmentField.value.split('.')) {
              if (context.hasOwnProperty(key)) {
                context = context[key];
              } else {
                throw new ModuleError({
                  ...errors.CUSTOM_ENDPOINT_CONTEXT_MISSING,
                  message: `Field ${r.assignmentField.value} is missing from context`,
                });
              }
            }
            createString += constructAssignment(
              r.schemaField,
              r.action,
              JSON.stringify(context),
            );
            createString += ',';
          } else {
            createString += constructAssignment(
              r.schemaField,
              r.action,
              JSON.stringify(r.assignmentField.value),
            );
            createString += ',';
          }
        },
      );
      while (createString.charAt(createString.length - 1) === ',') {
        createString = createString.slice(0, -1);
      }
    }

    let sort: { [field: string]: -1 | 1 } | undefined = undefined;
    if (endpoint.sorted && params.sort && params.sort.length > 0) {
      sort = constructSortObj(params.sort);
      assertSortableFields(
        sort,
        getSortableFields(
          this.database.getSchemaModel(endpoint.selectedSchemaName).model,
        ),
      );
    }
    if (endpoint.operation === OperationsEnum.GET) {
      assertClientPopulate(
        this.database,
        endpoint.selectedSchemaName,
        params['populate'],
      );
    }

    let createObj: Indexable;
    try {
      createObj = JSON.parse(`{${createString}}`) as Indexable;
    } catch {
      throw new ModuleError(errors.CUSTOM_ENDPOINT_PAYLOAD_INVALID);
    }
    let promise;
    if (endpoint.operation === OperationsEnum.GET) {
      const collect = (limit?: number) =>
        new ResponseCollector(
          {
            operation: 'findMany',
            schema: endpoint.selectedSchemaName,
            caller: 'custom endpoint',
            limit,
          },
          'documents',
        );
      if (endpoint.paginated) {
        const page = clampClientPage(params['skip'], params['limit']);
        const documentsPromise = this.database
          .getSchemaModel(endpoint.selectedSchemaName)
          .model.findMany(searchQuery, {
            skip: page.skip,
            limit: page.limit,
            scope,
            userId: call.request.context.user?._id,
            sort,
            populate: params['populate'],
            response: collect(page.limit),
          });
        const countPromise = this.database
          .getSchemaModel(endpoint.selectedSchemaName)
          .model.countDocuments(searchQuery, {
            scope,
            userId: call.request.context.user?._id,
          });
        promise = Promise.all([documentsPromise, countPromise]);
      } else {
        promise = this.database
          .getSchemaModel(endpoint.selectedSchemaName)
          .model.findMany(searchQuery, {
            sort,
            populate: params['populate'],
            scope,
            userId: call.request.context.user?._id,
            response: collect(),
          });
      }
    } else if (endpoint.operation === OperationsEnum.POST) {
      promise = this.database
        .getSchemaModel(endpoint.selectedSchemaName)
        .model.create(createObj, { scope, userId: call.request.context.user?._id });
    } else if (endpoint.operation === OperationsEnum.PUT) {
      promise = this.database
        .getSchemaModel(endpoint.selectedSchemaName)
        .model.updateMany(searchQuery, createObj, {
          scope,
          userId: call.request.context.user?._id,
        });
    } else if (endpoint.operation === OperationsEnum.DELETE) {
      promise = this.database
        .getSchemaModel(endpoint.selectedSchemaName)
        .model.deleteMany(searchQuery, { scope, userId: call.request.context.user?._id });
    } else if (endpoint.operation === OperationsEnum.PATCH) {
      promise = this.database
        .getSchemaModel(endpoint.selectedSchemaName)
        .model.updateMany(searchQuery, createObj, {
          scope,
          userId: call.request.context.user?._id,
        });
    } else {
      process.exit(-1);
    }

    return promise
      .then((r: any) => {
        const { model } = this.database.getSchemaModel(endpoint.selectedSchemaName);
        const visible = (document: Doc) => withoutHiddenFields(model, document);
        if (endpoint.operation === OperationsEnum.POST) {
          r = [visible(r)];
        } else if (endpoint.operation === OperationsEnum.PUT) {
          // find a way to return updated documents
          r = ['Ok'];
        } else if (endpoint.operation === OperationsEnum.GET) {
          r = endpoint.paginated
            ? { documents: r[0].map(visible), count: r[1] }
            : r.map(visible);
        }
        return r;
      })
      .catch(rethrowDatabaseError());
  }
}

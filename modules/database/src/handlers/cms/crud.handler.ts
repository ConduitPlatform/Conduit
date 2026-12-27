import {
  ConduitGrpcSdk,
  ParsedRouterRequest,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import { DatabaseAdapter } from '../../adapters/DatabaseAdapter.js';
import { MongooseSchema } from '../../adapters/mongoose-adapter/MongooseSchema.js';
import { SequelizeSchema } from '../../adapters/sequelize-adapter/SequelizeSchema.js';
import { Doc } from '../../interfaces/index.js';
import {
  assertClientPopulate,
  findSchema,
  getSortableFields,
  getUpdatedDocument,
  withoutHiddenFields,
} from './utils.js';
import { assertSortableFields, constructSortObj } from '../utils.js';
import { buildFilter } from './listFilters.js';
import { clampClientPage } from './pagination.js';
import { ModuleError } from '@conduitplatform/module-tools';
import { rethrowDatabaseError } from '../../utils/databaseErrors.js';
import { DOCUMENT_NOT_MODIFIABLE, errors } from '../../errors.js';
import { ResponseCollector } from '../../adapters/utils/responseSize.js';

export class CmsHandlers {
  constructor(
    private readonly grpcSdk: ConduitGrpcSdk,
    private readonly database: DatabaseAdapter<MongooseSchema | SequelizeSchema>,
  ) {}

  async getDocuments(
    call: ParsedRouterRequest,
    schemaName: string,
  ): Promise<UnparsedRouterResponse> {
    const { skip, limit, sort, populate, scope } = call.request.params;
    const model = findSchema(schemaName, this.database);

    const { skip: skipNumber, limit: limitNumber } = clampClientPage(skip, limit);

    let parsedSort: { [key: string]: -1 | 1 } | undefined = undefined;
    if (sort && sort.length > 0) {
      parsedSort = constructSortObj(sort);
      assertSortableFields(parsedSort, getSortableFields(model));
    }
    assertClientPopulate(this.database, schemaName, populate);
    // a new object for each call, since the SQL adapters change the one they get
    const filter = () =>
      buildFilter(
        model.originalSchema,
        this.database.getDatabaseType(),
        call.request.queryParams,
      );
    const documentsPromise = model
      .findMany(filter(), {
        skip: skipNumber,
        limit: limitNumber,
        sort: parsedSort,
        populate,
        userId: call.request.context.user?._id,
        scope,
        response: new ResponseCollector(
          {
            operation: 'findMany',
            schema: schemaName,
            caller: 'cms',
            limit: limitNumber,
          },
          'documents',
        ),
      })
      .catch(rethrowDatabaseError());
    const countPromise = model
      .countDocuments(filter(), { userId: call.request.context.user?._id, scope })
      .catch(rethrowDatabaseError());
    const [documents, count] = await Promise.all([documentsPromise, countPromise]);

    return {
      documents: documents.map((doc: Doc) => withoutHiddenFields(model, doc)),
      count,
    };
  }

  async getDocumentById(
    call: ParsedRouterRequest,
    schemaName: string,
  ): Promise<UnparsedRouterResponse> {
    const { scope, id, populate } = call.request.params;
    const model = findSchema(schemaName, this.database);
    assertClientPopulate(this.database, schemaName, populate);
    const document: Doc | undefined = await model
      .findOne(
        { _id: id },
        {
          populate,
          userId: call.request.context.user?._id,
          scope,
        },
      )
      .catch(rethrowDatabaseError());
    if (!document) {
      throw new ModuleError(errors.DOCUMENT_NOT_FOUND);
    }
    return withoutHiddenFields(model, document);
  }

  async createDocument(
    call: ParsedRouterRequest,
    schemaName: string,
  ): Promise<UnparsedRouterResponse> {
    const { scope } = call.request.queryParams;
    const model = findSchema(schemaName, this.database);
    const document = await model
      .create(call.request.bodyParams, {
        userId: call.request.context.user?._id,
        scope,
      })
      .catch(rethrowDatabaseError());
    return withoutHiddenFields(model, document);
  }

  async createManyDocuments(
    call: ParsedRouterRequest,
    schemaName: string,
  ): Promise<UnparsedRouterResponse> {
    const { scope } = call.request.queryParams;

    const inputDocuments = call.request.params.docs;
    const model = findSchema(schemaName, this.database);
    const newDocuments = await model
      .createMany(inputDocuments, {
        userId: call.request.context.user?._id,
        scope,
      })
      .catch(rethrowDatabaseError());
    return { docs: newDocuments.map((doc: Doc) => withoutHiddenFields(model, doc)) };
  }

  async updateDocument(
    call: ParsedRouterRequest,
    schemaName: string,
  ): Promise<UnparsedRouterResponse> {
    const { scope } = call.request.queryParams;
    const { id } = call.request.urlParams;
    const model = findSchema(schemaName, this.database);
    assertClientPopulate(this.database, schemaName, call.request.queryParams?.populate);
    return getUpdatedDocument(model, id, false, call.request.bodyParams, {
      userId: call.request.context.user?._id,
      scope,
      populate: call.request.queryParams?.populate,
    }).catch((e: Error) => {
      throw e;
    });
  }

  async updateManyDocuments(
    call: ParsedRouterRequest,
    schemaName: string,
  ): Promise<UnparsedRouterResponse> {
    const { scope } = call.request.queryParams;

    const model = findSchema(schemaName, this.database);
    const updatedDocuments: Doc[] = [];
    for (const doc of call.request.params.docs) {
      const updatedDocument = await model
        .findByIdAndReplace(doc._id, doc, {
          userId: call.request.context.user?._id,
          scope,
          keepHidden: true,
        })
        .catch(rethrowDatabaseError());
      updatedDocuments.push(withoutHiddenFields(model, updatedDocument));
    }
    return { docs: updatedDocuments };
  }

  async patchDocument(
    call: ParsedRouterRequest,
    schemaName: string,
  ): Promise<UnparsedRouterResponse> {
    const { scope } = call.request.queryParams;
    const { id } = call.request.urlParams;
    const model = findSchema(schemaName, this.database);
    assertClientPopulate(this.database, schemaName, call.request.queryParams?.populate);
    return getUpdatedDocument(model, id, true, call.request.bodyParams, {
      userId: call.request.context.user?._id,
      scope,
      populate: call.request.queryParams?.populate,
    }).catch((e: Error) => {
      throw e;
    });
  }

  async patchManyDocuments(
    call: ParsedRouterRequest,
    schemaName: string,
  ): Promise<UnparsedRouterResponse> {
    const { scope } = call.request.queryParams;

    const model = findSchema(schemaName, this.database);
    const updatedDocuments: Doc[] = [];
    for (const doc of call.request.params.docs) {
      const updatedDocument = await model
        .findByIdAndUpdate(doc._id, doc, {
          userId: call.request.context.user?._id,
          scope,
          keepHidden: true,
        })
        .catch(rethrowDatabaseError());
      updatedDocuments.push(withoutHiddenFields(model, updatedDocument));
    }
    return { docs: updatedDocuments };
  }

  async deleteDocument(
    call: ParsedRouterRequest,
    schemaName: string,
  ): Promise<UnparsedRouterResponse> {
    const { scope } = call.request.queryParams;
    const { id } = call.request.urlParams;
    const model = findSchema(schemaName, this.database);
    const { deletedCount } = await model
      .deleteOne(
        { _id: id },
        {
          userId: call.request.context.user?._id,
          scope,
        },
      )
      .catch(rethrowDatabaseError());
    if (deletedCount === 0) {
      throw new ModuleError(DOCUMENT_NOT_MODIFIABLE);
    }
    return 'Ok';
  }
}

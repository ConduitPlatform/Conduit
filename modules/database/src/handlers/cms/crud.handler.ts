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
} from './utils.js';
import { assertSortableFields, constructSortObj } from '../utils.js';
import { clampClientPage } from './pagination.js';
import { ModuleError } from '@conduitplatform/module-tools';
import { rethrowDatabaseError } from '../../utils/databaseErrors.js';
import { errors } from '../../errors.js';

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
    assertClientPopulate(
      this.database,
      schemaName,
      populate,
      call.request.context.user?._id,
    );
    const documentsPromise = model
      .findMany(
        {},
        {
          skip: skipNumber,
          limit: limitNumber,
          sort: parsedSort,
          populate,
          userId: call.request.context.user?._id,
          scope,
        },
      )
      .catch(rethrowDatabaseError());
    const countPromise = model
      .countDocuments({}, { userId: call.request.context.user?._id, scope })
      .catch(rethrowDatabaseError());
    const [documents, count] = await Promise.all([documentsPromise, countPromise]);

    return { documents, count };
  }

  async getDocumentById(
    call: ParsedRouterRequest,
    schemaName: string,
  ): Promise<UnparsedRouterResponse> {
    const { scope, id, populate } = call.request.params;
    const model = findSchema(schemaName, this.database);
    assertClientPopulate(
      this.database,
      schemaName,
      populate,
      call.request.context.user?._id,
    );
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
    return document;
  }

  async createDocument(
    call: ParsedRouterRequest,
    schemaName: string,
  ): Promise<UnparsedRouterResponse> {
    const { scope } = call.request.queryParams;
    const model = findSchema(schemaName, this.database);
    return model
      .create(call.request.bodyParams, {
        userId: call.request.context.user?._id,
        scope,
      })
      .catch(rethrowDatabaseError());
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
    return { docs: newDocuments };
  }

  async updateDocument(
    call: ParsedRouterRequest,
    schemaName: string,
  ): Promise<UnparsedRouterResponse> {
    const { scope } = call.request.queryParams;
    const { id } = call.request.urlParams;
    const model = findSchema(schemaName, this.database);
    assertClientPopulate(
      this.database,
      schemaName,
      call.request.queryParams?.populate,
      call.request.context.user?._id,
    );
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
        })
        .catch(rethrowDatabaseError());
      updatedDocuments.push(updatedDocument);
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
    assertClientPopulate(
      this.database,
      schemaName,
      call.request.queryParams?.populate,
      call.request.context.user?._id,
    );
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
        })
        .catch(rethrowDatabaseError());
      updatedDocuments.push(updatedDocument);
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
    await model
      .deleteOne(
        { _id: id },
        {
          userId: call.request.context.user?._id,
          scope,
        },
      )
      .catch(rethrowDatabaseError());

    return 'Ok';
  }
}

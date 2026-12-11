import { Indexable } from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import { DatabaseAdapter } from '../../adapters/DatabaseAdapter.js';
import { MongooseSchema } from '../../adapters/mongoose-adapter/MongooseSchema.js';
import { SequelizeSchema } from '../../adapters/sequelize-adapter/SequelizeSchema.js';
import { Doc, Schema } from '../../interfaces/index.js';
import { rethrowDatabaseError } from '../../utils/databaseErrors.js';
import { assertPopulateAllowed, PopulateSchemaInfo } from './populatePolicy.js';

export function findSchema(
  schemaName: string,
  database: DatabaseAdapter<MongooseSchema | SequelizeSchema>,
) {
  return database.getSchemaModel(schemaName).model;
}

function getAllowedModuleSchemas(): string[] {
  try {
    const configured = (
      ConfigController.getInstance().config as
        { cms?: { populatableModuleSchemas?: string[] } } | undefined
    )?.cms?.populatableModuleSchemas;
    return Array.isArray(configured) ? configured : [];
  } catch {
    return [];
  }
}

function schemaInfo(
  database: DatabaseAdapter<MongooseSchema | SequelizeSchema>,
  name: string,
): PopulateSchemaInfo | undefined {
  try {
    return database.getSchemaModel(name).model
      .originalSchema as unknown as PopulateSchemaInfo;
  } catch {
    return undefined;
  }
}

/** Applies the populate read rules of every relation hop to a client request. */
export function assertClientPopulate(
  database: DatabaseAdapter<MongooseSchema | SequelizeSchema>,
  schemaName: string,
  populate: string[] | undefined,
  userId: string | undefined,
) {
  if (!populate || populate.length === 0) return;
  const root = schemaInfo(database, schemaName);
  if (!root) return;
  assertPopulateAllowed(populate, root, {
    resolveSchema: name => schemaInfo(database, name),
    allowedModuleSchemas: getAllowedModuleSchemas(),
    authenticated: !!userId,
  });
}

/** Schema fields as compiled for reads, used to validate client sort keys. */
export function getSortableFields(model: Schema): Record<string, unknown> {
  const original = model.originalSchema as unknown as {
    compiledFields?: Record<string, unknown>;
    fields: Record<string, unknown>;
  };
  return original.compiledFields ?? original.fields;
}

export async function getUpdatedDocument(
  model: Schema,
  id: string,
  patch: boolean = false,
  data: Indexable,
  options: {
    populate?: string[];
    userId?: string;
    scope?: string;
  },
) {
  let updatedDocument: Doc;
  if (!patch) {
    updatedDocument = await model
      .findByIdAndReplace(id, data, {
        userId: options.userId,
        scope: options.scope,
      })
      .catch(rethrowDatabaseError());
  } else {
    updatedDocument = await model
      .findByIdAndUpdate(id, data, {
        userId: options.userId,
        scope: options.scope,
      })
      .catch(rethrowDatabaseError());
  }
  updatedDocument = await model
    .findOne(
      { _id: updatedDocument._id },
      {
        populate: options.populate,
        userId: options.userId,
        scope: options.scope,
        readPreference: 'primary',
      },
    )
    .catch(rethrowDatabaseError());

  return updatedDocument;
}

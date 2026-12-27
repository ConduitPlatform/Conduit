import { Indexable } from '@conduitplatform/grpc-sdk';
import { ModuleError } from '@conduitplatform/module-tools';
import { isNil } from 'lodash-es';
import { DatabaseAdapter } from '../../adapters/DatabaseAdapter.js';
import { MongooseSchema } from '../../adapters/mongoose-adapter/MongooseSchema.js';
import { SequelizeSchema } from '../../adapters/sequelize-adapter/SequelizeSchema.js';
import { Doc, Schema } from '../../interfaces/index.js';
import { errors } from '../../errors.js';
import { rethrowDatabaseError } from '../../utils/databaseErrors.js';
import { omitHiddenFields } from '../../utils/hiddenFields.js';
import { assertPopulateAllowed, PopulateSchemaInfo } from './populatePolicy.js';

export function findSchema(
  schemaName: string,
  database: DatabaseAdapter<MongooseSchema | SequelizeSchema>,
) {
  return database.getSchemaModel(schemaName).model;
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

export function assertClientPopulate(
  database: DatabaseAdapter<MongooseSchema | SequelizeSchema>,
  schemaName: string,
  populate: string[] | undefined,
) {
  if (!populate || populate.length === 0) return;
  const root = schemaInfo(database, schemaName);
  if (!root) return;
  assertPopulateAllowed(populate, root, name => schemaInfo(database, name));
}

export function getSortableFields(model: Schema): Record<string, unknown> {
  const original = model.originalSchema as unknown as {
    compiledFields?: Record<string, unknown>;
    fields: Record<string, unknown>;
  };
  return original.compiledFields ?? original.fields;
}

/** A document for a client, without the fields that are hidden from clients. */
export function withoutHiddenFields(model: Schema, document: Doc): Doc {
  const plain = typeof document?.toObject === 'function' ? document.toObject() : document;
  return omitHiddenFields(plain, getSortableFields(model), name => {
    const related = model.adapter.models[name] as Schema | undefined;
    return related && getSortableFields(related);
  });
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
        keepHidden: true,
      })
      .catch(rethrowDatabaseError());
  } else {
    updatedDocument = await model
      .findByIdAndUpdate(id, data, {
        userId: options.userId,
        scope: options.scope,
        keepHidden: true,
      })
      .catch(rethrowDatabaseError());
  }
  if (isNil(updatedDocument)) {
    throw new ModuleError(errors.DOCUMENT_NOT_FOUND);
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

  return withoutHiddenFields(model, updatedDocument);
}

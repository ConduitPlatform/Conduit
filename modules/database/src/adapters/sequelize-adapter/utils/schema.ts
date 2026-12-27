import { createHash } from 'node:crypto';
import { DataTypes, ModelStatic, Sequelize, Transaction } from 'sequelize';
import { ConduitGrpcSdk, Indexable, UntypedArray } from '@conduitplatform/grpc-sdk';
import { SequelizeSchema } from '../SequelizeSchema.js';
import { ConduitDatabaseSchema, ParsedQuery } from '../../../interfaces/index.js';
import { isNil } from 'lodash-es';
import { validateFieldChanges, validateFieldConstraints } from '../../utils/index.js';
import { isHidden } from '../../../handlers/utils.js';

import * as deepdash from 'deepdash-es/standalone';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../../errors.js';

/** MySQL has 64 characters, also for the names it gives to the foreign keys of the table. */
const SELF_JOIN_TABLE_LENGTH = 56;
const SELF_JOIN_TABLE_PREFIX = SELF_JOIN_TABLE_LENGTH - 9;

/** What the tables behind lists of a schema that relate to itself begin with. */
export const selfJoinTablePrefix = (collectionName: string, schemaName: string) =>
  `${collectionName}_${schemaName}_`.slice(0, SELF_JOIN_TABLE_PREFIX);

function selfJoinTable(collectionName: string, schemaName: string, relation: string) {
  const name = `${collectionName}_${schemaName}_${relation}`;
  if (name.length <= SELF_JOIN_TABLE_LENGTH) return name;
  const hash = createHash('sha1').update(name).digest('hex').slice(0, 8);
  return `${name.slice(0, SELF_JOIN_TABLE_PREFIX)}_${hash}`;
}

/** The table behind an array relation, and its column with the ids of the related schema. */
export function joinTable(
  collectionName: string,
  schemaName: string,
  relation: string,
  relatedName: string,
) {
  // Older versions gave a relation of a schema to itself a table with one column for both
  // ids, which cannot tell what is related to what. It has a table of its own instead.
  return relatedName === schemaName
    ? {
        table: selfJoinTable(collectionName, schemaName, relation),
        relatedKey: `related_${relatedName}`,
      }
    : { table: `${collectionName}_${relatedName}`, relatedKey: relatedName };
}

export const extractRelations = (
  name: string,
  originalSchema: ConduitDatabaseSchema,
  model: ModelStatic<any>,
  relations: { [key: string]: SequelizeSchema | SequelizeSchema[] },
  isView = false,
) => {
  for (const relation in relations) {
    if (relations.hasOwnProperty(relation)) {
      const value = relations[relation];
      // many-to-many relations cannot be null
      if (Array.isArray(value)) {
        const item = value[0];
        // Without otherKey, Sequelize takes it from the opposite association, which it does
        // not find once a schema was registered again.
        const { table: through, relatedKey: otherKey } = joinTable(
          isView ? originalSchema.collectionName : model.name,
          name,
          relation,
          item.originalSchema.name,
        );
        if (isView) {
          // A view reads the join table of its schema. No constraints: they would end up
          // on that table and point to the view.
          model.belongsToMany(item.model, {
            foreignKey: name,
            otherKey,
            as: relation,
            through,
            constraints: false,
          });
        } else if (
          item.model.associations[model.name + '_' + relation] &&
          item.model.associations[model.name + '_' + relation].foreignKey === otherKey
        ) {
          model.belongsToMany(item.model, {
            foreignKey: name,
            otherKey,
            as: relation,
            through,
          });
        } else if (
          item.model.associations[model.name + '_' + relation] &&
          item.model.associations[model.name + '_' + relation].foreignKey !== otherKey
        ) {
          throw new ModuleError({
            ...errors.SCHEMA_FIELDS_INVALID,
            message: `Relation ${relation} already exists on ${item.model.name} with a different foreign key`,
          });
        } else {
          model.belongsToMany(item.model, {
            foreignKey: name,
            otherKey,
            as: relation,
            through,
          });
          item.model.belongsToMany(model, {
            foreignKey: otherKey,
            otherKey: name,
            as: model.name + '_' + relation,
            through,
          });
        }
      } else {
        const relationsField = findOriginalSchemaField(originalSchema, relation);
        model.belongsTo(value.model, {
          foreignKey: {
            name: relation + 'Id',
            allowNull: !(relationsField as any).required,
            defaultValue: (relationsField as any).default,
          },
          as: relation,
          constraints: false,
        });
      }
    }
  }
};

const findOriginalSchemaField = (
  originalSchema: ConduitDatabaseSchema,
  field: string,
) => {
  if (field.indexOf('_') === -1) {
    return originalSchema.compiledFields[field];
  } else {
    const fieldParts = field.split('_');
    let currentField: any = originalSchema.compiledFields[fieldParts[0]];
    for (let i = 1; i < fieldParts.length; i++) {
      if (currentField.type) {
        currentField = currentField.type[fieldParts[i]];
      } else {
        currentField = currentField[fieldParts[i]];
      }
    }
    return currentField;
  }
};

export const sqlTypesProcess = (
  sequelize: Sequelize,
  originalSchema: Indexable,
  schema: Indexable,
  excludedFields: string[],
) => {
  let primaryKeyExists = false;
  let idField: string | null = null;
  // hidden lists, whose `type` and items are visited too but are not fields
  const hiddenLists = new Set<unknown>();

  deepdash.eachDeep(
    originalSchema.fields,
    //@ts-ignore
    (value: Indexable, key: string, parentValue: Indexable) => {
      if (
        isNil(parentValue) ||
        !parentValue.hasOwnProperty(key) ||
        isNil(parentValue[key])
      ) {
        return true;
      }

      const field = parentValue[key];
      if (!hiddenLists.has(parentValue) && isHidden(field)) {
        excludedFields.push(key);
        const items = Array.isArray(field) ? field : field.type;
        if (Array.isArray(items)) hiddenLists.add(field).add(items);
      }

      if (parentValue[key].hasOwnProperty('primaryKey') && parentValue[key].primaryKey) {
        primaryKeyExists = true;
        idField = key;
      }
    },
  );
  if (!primaryKeyExists) {
    schema.fields._id = {
      type: DataTypes.UUID,
      defaultValue: DataTypes.UUIDV4,
      primaryKey: true,
    };
  } else {
    schema.fields._id = {
      type: DataTypes.VIRTUAL,
      get() {
        return `${this[idField!]}`;
      },
    };
  }
  return idField ?? '_id';
};

export async function getTransactionAndParsedQuery(
  transaction: Transaction | undefined,
  query: string | ParsedQuery,
  sequelize: Sequelize,
): Promise<{ t: Transaction; parsedQuery: ParsedQuery; transactionProvided: boolean }> {
  let t: Transaction | undefined = transaction;
  const transactionProvided = transaction !== undefined;
  let parsedQuery: ParsedQuery;
  if (typeof query === 'string') {
    parsedQuery = JSON.parse(query);
  } else {
    parsedQuery = query;
  }
  if (parsedQuery.hasOwnProperty('$set')) {
    parsedQuery = parsedQuery['$set'];
  }
  if (isNil(t)) {
    t = await sequelize.transaction({ type: Transaction.TYPES.IMMEDIATE });
  }
  return { t, parsedQuery, transactionProvided };
}

export function compileSchema(
  schema: ConduitDatabaseSchema,
  registeredSchemas: Map<string, ConduitDatabaseSchema>,
  sequelizeModels: Indexable,
): ConduitDatabaseSchema {
  let compiledSchema = JSON.parse(JSON.stringify(schema));
  validateFieldConstraints(compiledSchema, 'sql');
  (compiledSchema as any).fields = JSON.parse(JSON.stringify(schema.compiledFields));
  if (registeredSchemas.has(compiledSchema.name)) {
    if (compiledSchema.name !== 'Config') {
      compiledSchema = validateFieldChanges(
        registeredSchemas.get(compiledSchema.name)!,
        compiledSchema,
      );
    }
    delete sequelizeModels[compiledSchema.collectionName];
  }
  return compiledSchema;
}

type Relation = {
  type: 'Relation';
  model: string;
  required?: boolean;
  select?: boolean;
};

type ExtractedRelations = {
  [p: string]: Relation | Relation[];
};

export async function resolveRelatedSchemas(
  schema: ConduitDatabaseSchema,
  extractedRelations: ExtractedRelations,
  models: Indexable,
) {
  const relatedSchemas: { [key: string]: SequelizeSchema | SequelizeSchema[] } = {};

  if (Object.keys(extractedRelations).length > 0) {
    let pendingModels: string[] = [];
    for (const relation in extractedRelations) {
      const rel = Array.isArray(extractedRelations[relation])
        ? (extractedRelations[relation] as UntypedArray)[0]
        : extractedRelations[relation];
      // Wait until the related adapter exists, not until it has synced.
      // Same-module cycles construct in parallel under Promise.all; waiting
      // for .synced deadlocks because neither side can sync until this returns.
      if (!models[rel.model] && schema.name !== rel.model) {
        if (!pendingModels.includes(rel.model)) {
          pendingModels.push(rel.model);
        }
        if (Array.isArray(extractedRelations[relation])) {
          relatedSchemas[relation] = [rel.model];
        } else {
          relatedSchemas[relation] = rel.model;
        }
      } else {
        if (Array.isArray(extractedRelations[relation])) {
          relatedSchemas[relation] = [models[rel.model]];
        } else {
          relatedSchemas[relation] = models[rel.model];
        }
      }
    }
    while (pendingModels.length > 0) {
      await ConduitGrpcSdk.Sleep(500);
      pendingModels = pendingModels.filter(model => {
        if (!models[model]) {
          return true;
        }
        for (const schemaName in relatedSchemas) {
          const simple = Array.isArray(relatedSchemas[schemaName])
            ? (relatedSchemas[schemaName] as SequelizeSchema[])[0]
            : relatedSchemas[schemaName];
          // @ts-ignore
          if (simple === model) {
            relatedSchemas[schemaName] = Array.isArray(relatedSchemas[schemaName])
              ? [models[model]]
              : models[model];
          }
        }
      });
    }
  }
  return relatedSchemas;
}

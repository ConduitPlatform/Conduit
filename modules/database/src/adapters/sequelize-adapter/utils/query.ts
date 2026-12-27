import { ParsedQuery } from '../../SchemaAdapter.js';
import { isEmpty, isNil, xor } from 'lodash-es';
import { parseQuery } from '../parser/index.js';
import { SequelizeSchema } from '../SequelizeSchema.js';
import { Model, ModelStatic, Transaction } from 'sequelize';
import { Indexable } from '@conduitplatform/grpc-sdk';

/** What a read leaves out: hidden fields, and the columns that hidden relations have. */
function excludedColumns({
  excludedFields,
  extractedRelations,
  objectDotPathMapping,
}: SequelizeSchema) {
  const hiddenRelations = Object.keys(extractedRelations).filter(relation => {
    const field = (objectDotPathMapping[relation] ?? relation).split('.').pop()!;
    return !Array.isArray(extractedRelations[relation]) && excludedFields.includes(field);
  });
  return [...excludedFields, ...hiddenRelations.map(relation => `${relation}Id`)];
}

export function parseQueryFilter(
  sequelizeSchema: SequelizeSchema,
  parsedQuery: ParsedQuery,
  options?: { populate?: string[]; select?: string },
) {
  const queryOptions = !isNil(options)
    ? { ...options, exclude: excludedColumns(sequelizeSchema) }
    : {};
  const parsingResult = parseQuery(
    sequelizeSchema.originalSchema,
    parsedQuery,
    sequelizeSchema.adapter.sequelize.getDialect(),
    sequelizeSchema.extractedRelations,
    queryOptions,
    sequelizeSchema.objectDotPaths,
    sequelizeSchema.objectDotPathMapping,
  );

  const filter = parsingResult.query ?? {};
  return { filter, parsingResult };
}

export function includeRelations(
  sequelizeSchema: SequelizeSchema,
  relationDirectory: string[],
  populate: string[],
) {
  return constructRelationInclusion(sequelizeSchema, relationDirectory, true).concat(
    constructRelationInclusion(
      sequelizeSchema,
      populate?.filter(p => !relationDirectory.includes(p)) || [],
    ),
  );
}

export function constructRelationInclusion(
  sequelizeSchema: SequelizeSchema,
  populate?: string[],
  required?: boolean,
) {
  const inclusionArray: {
    model: ModelStatic<any>;
    as: string;
    required: boolean;
    include?: any;
    attributes?: { exclude: string[] };
  }[] = [];
  if (!populate) return inclusionArray;
  for (const population of populate) {
    if (population.indexOf('.') > -1) {
      let path = population.split('.');
      let relationName = path[0];
      for (const objectPath of sequelizeSchema.objectDotPaths) {
        if (population.startsWith(objectPath)) {
          relationName = objectPath.replace(/\./g, '_');
          if (population === objectPath) {
            path = [relationName];
          } else {
            path = [relationName].concat(
              population
                .replace(objectPath + (population === objectPath ? '' : '.'), '')
                .split('.'),
            );
          }
          break;
        }
      }
      const relationTarget = sequelizeSchema.extractedRelations[relationName];
      if (!relationTarget) continue;
      const relationSchema: SequelizeSchema = Array.isArray(relationTarget)
        ? relationTarget[0]
        : relationTarget;

      const relationObject: {
        model: ModelStatic<any>;
        as: string;
        required: boolean;
        include?: any;
        attributes?: { exclude: string[] };
      } = {
        model: relationSchema.model,
        as: relationName,
        required: required || false,
        attributes: {
          exclude: excludedColumns(relationSchema).concat(
            path.length === 1 || Array.isArray(relationSchema.extractedRelations[path[1]])
              ? []
              : [`${path[1]}Id`],
          ),
        },
      };
      path.shift();
      if (path.length > 0) {
        path = [path.join('.')];
        relationObject.include = constructRelationInclusion(
          relationSchema,
          path,
          required,
        );
      }
      inclusionArray.push(relationObject);
    } else {
      const relationTarget = sequelizeSchema.extractedRelations[population];
      if (!relationTarget) continue;
      const relationSchema = Array.isArray(relationTarget)
        ? relationTarget[0]
        : relationTarget;
      const relationObject: {
        model: ModelStatic<any>;
        as: string;
        required: boolean;
        include?: any;
        attributes?: { exclude: string[] };
      } = {
        model: relationSchema.model,
        as: population,
        required: required || false,
        attributes: { exclude: excludedColumns(relationSchema) },
      };
      inclusionArray.push(relationObject);
    }
  }
  return inclusionArray;
}

export async function createWithPopulation(
  sequelizeSchema: SequelizeSchema,
  doc: Model,
  relationObjects: Indexable,
  transaction?: Transaction,
) {
  let hasOne = false;
  for (const relation in sequelizeSchema.extractedRelations) {
    if (!sequelizeSchema.extractedRelations.hasOwnProperty(relation)) continue;
    if (!relationObjects.hasOwnProperty(relation)) continue;
    const relationTarget = sequelizeSchema.extractedRelations[relation];
    hasOne = true;
    // The setters write (join rows, or the foreign key), so they run in the same
    // transaction as the document and are awaited: a rollback takes them with it.
    if (Array.isArray(relationTarget)) {
      const association = sequelizeSchema.model.associations[relation] as any;
      // @ts-ignore
      await doc[association.accessors.set](relationObjects[relation], { transaction });
    } else {
      const actualRel = relation.charAt(0).toUpperCase() + relation.slice(1);
      // @ts-ignore
      await doc[`set${actualRel}`](relationObjects[relation], { transaction });
    }
  }
  return hasOne ? doc.save({ transaction }) : doc;
}

/**
 * Array relations of a schema to the same other schema share one join table, so a read
 * returns the ids of all of them for each. Leaves out the ones that an update sends back
 * as they are stored, which would undo the change of another one.
 */
export async function omitUnchangedLists(
  sequelizeSchema: SequelizeSchema,
  doc: Model,
  relationObjects: Indexable,
  transaction?: Transaction,
) {
  const { model } = sequelizeSchema;
  const associations = Object.keys(relationObjects).map(
    relation => model.associations[relation] as any,
  );
  for (const { as, foreignKey, otherKey, through } of associations) {
    const shares = (other: any) =>
      other.as !== as && other.through.model === through.model;
    if (!associations.some(shares)) continue;
    const rows: Indexable[] = await through.model.findAll({
      where: { [foreignKey]: doc.get(model.primaryKeyAttribute) },
      attributes: [otherKey],
      raw: true,
      transaction,
    });
    const stored = rows.map(row => row[otherKey]);
    if (isEmpty(xor(stored, relationObjects[as]))) delete relationObjects[as];
  }
}

/** The id of a related document, which can also be given as the (populated) document. */
const relatedId = (value: any) => value?._id ?? value;

export function extractRelationsModification(
  sequelizeSchema: SequelizeSchema,
  parsedQuery: ParsedQuery,
) {
  const relationObjects = {};
  for (const target in parsedQuery) {
    if (!parsedQuery.hasOwnProperty(target)) continue;
    if (sequelizeSchema.extractedRelations.hasOwnProperty(target)) {
      if (Array.isArray(parsedQuery[target])) {
        // @ts-ignore
        relationObjects[target] = parsedQuery[target].map(relatedId);
        delete parsedQuery[target];
      } else {
        parsedQuery[target + 'Id'] = relatedId(parsedQuery[target]);
        delete parsedQuery[target];
      }
    }
  }
  return relationObjects;
}

/** The array relations whose ids a read returns: the selected ones that are not populated. */
export function unpopulatedArrayRelations(
  sequelizeSchema: SequelizeSchema,
  options?: { populate?: string[]; select?: string },
) {
  const { extractedRelations, excludedFields, objectDotPathMapping } = sequelizeSchema;
  const fields = options?.select?.split(' ').filter(field => field !== '') ?? [];
  const listed = fields.filter(field => !/^[+-]/.test(field));
  return Object.keys(extractedRelations).filter(relation => {
    if (!Array.isArray(extractedRelations[relation])) return false;
    const path = objectDotPathMapping[relation] ?? relation;
    const covers = (field: string) => path === field || path.startsWith(`${field}.`);
    if (options?.populate?.some(p => p === path || p.startsWith(`${path}.`)))
      return false;
    if (fields.includes(`+${path}`)) return true;
    if (listed.length > 0) return listed.some(covers);
    if (excludedFields.includes(path.split('.').pop()!)) return false;
    return !fields.some(field => field[0] === '-' && covers(field.slice(1)));
  });
}

/**
 * Adds the ids of array relations, which are rows of join tables, to the documents of a
 * read and to the documents it populated.
 */
export async function addRelatedIds(
  sequelizeSchema: SequelizeSchema,
  documents: Indexable[],
  options?: { populate?: string[]; select?: string },
  transaction?: Transaction | null,
) {
  if (documents.length === 0) return;
  const { model, extractedRelations, objectDotPathMapping } = sequelizeSchema;
  const key = model.primaryKeyAttribute;
  for (const relation of unpopulatedArrayRelations(sequelizeSchema, options)) {
    const { foreignKey, otherKey, through } = model.associations[relation] as any;
    const rows: Indexable[] = await through.model.findAll({
      where: { [foreignKey]: documents.map(document => document[key]) },
      attributes: [foreignKey, otherKey],
      order: [['createdAt', 'ASC']],
      raw: true,
      transaction,
    });
    const ids = new Map<string, string[]>();
    for (const row of rows) {
      const list = ids.get(row[foreignKey]) ?? [];
      list.push(row[otherKey]);
      ids.set(row[foreignKey], list);
    }
    for (const document of documents) document[relation] = ids.get(document[key]) ?? [];
  }
  for (const [relation, target] of Object.entries(extractedRelations)) {
    const path = objectDotPathMapping[relation] ?? relation;
    const populated = options?.populate?.filter(
      field => field === path || field.startsWith(`${path}.`),
    );
    if (!populated?.length) continue;
    const related = documents.flatMap(document => document[relation] ?? []);
    const populate = populated.map(field => field.slice(path.length + 1)).filter(Boolean);
    await addRelatedIds([target].flat()[0], related, { populate }, transaction);
  }
}

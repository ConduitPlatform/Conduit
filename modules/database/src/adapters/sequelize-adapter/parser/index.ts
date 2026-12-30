import { ParsedQuery } from '../../../interfaces/index.js';
import { Indexable } from '@conduitplatform/grpc-sdk';
import { literal, Op, WhereOptions } from 'sequelize';
import {
  escapeSqlLikePattern,
  normalizeLikePattern,
} from '../../../utils/likePattern.js';
import {
  cloneDeep,
  escapeRegExp,
  isArray,
  isBoolean,
  isNil,
  isNumber,
  isPlainObject,
  isString,
} from 'lodash-es';
import { SequelizeSchema } from '../SequelizeSchema.js';
import { preprocessQuery } from '../utils/pathUtils.js';
import { joinTable } from '../utils/schema.js';
import { encodeListItem } from '../utils/textList.js';

function arrayHandler(
  schema: Indexable,
  value: any,
  dialect: string,
  relations: {
    relations: { [key: string]: SequelizeSchema | SequelizeSchema[] };
    relationsDirectory: string[];
  },
) {
  const newArray = [];
  for (const val of value) {
    newArray.push(_parseQuery(schema, val, dialect, relations));
  }
  return newArray;
}

function constructOrArray(value: any) {
  const orArray = [];
  for (const v of value) {
    orArray.push(
      { [Op.like]: `${v}` },
      { [Op.like]: `${v};%` },
      { [Op.like]: `%;${v}` },
      { [Op.like]: `%;${v};%` },
    );
  }
  return orArray;
}

// only `%` stays a wildcard; SQLite needs an explicit ESCAPE clause
function likeValue(value: unknown, dialect: string) {
  const escaped = escapeSqlLikePattern(normalizeLikePattern(value));
  if (dialect === 'sqlite') {
    return literal(`'${escaped.replace(/'/g, "''")}' ESCAPE '\\'`);
  }
  return escaped;
}

function matchOperation(
  schema: Indexable,
  previousKey: any,
  operator: string,
  value: any,
  dialect: string,
  relations: {
    relations: { [key: string]: SequelizeSchema | SequelizeSchema[] };
    relationsDirectory: string[];
  },
) {
  switch (operator) {
    case '$eq':
      return { [Op.eq]: value };
    case '$exists':
      return value ? { [Op.ne]: null } : { [Op.eq]: null };
    case '$ne':
      // replace the parsed query with the sequelize-native equivalent
      if (value?.[Op.regexp]) {
        return { [Op.notRegexp]: value[Op.regexp] };
      }
      return { [Op.ne]: value };
    case '$gt':
      return { [Op.gt]: value };
    case '$not':
      // replace the parsed query with the sequelize-native equivalent
      if (value?.[Op.regexp]) {
        return { [Op.notRegexp]: value[Op.regexp] };
      }
      return { [Op.not]: value };
    case '$gte':
      return { [Op.gte]: value };
    case '$lt':
      return { [Op.lt]: value };
    case '$lte':
      return { [Op.lte]: value };
    case '$in':
      if (
        !isArray(schema.compiledFields[previousKey]) ||
        schema.compiledFields[previousKey][0].type === 'Relation'
      ) {
        return { [Op.in]: arrayHandler(schema, value, dialect, relations) };
      } else if (dialect === 'postgres') {
        return {
          [Op.overlap]: arrayHandler(schema, value, dialect, relations),
        };
      } else {
        return { [Op.or]: constructOrArray(value) };
      }
    case '$nin':
      return { [Op.notIn]: value };
    case '$or':
      return arrayHandler(schema, value, dialect, relations);
    case '$and':
      return arrayHandler(schema, value, dialect, relations);
    case '$like':
      return { [Op.like]: likeValue(value, dialect) };
    case '$ilike':
      // falls back to case-sensitive $like outside postgres
      return { [dialect === 'postgres' ? Op.iLike : Op.like]: likeValue(value, dialect) };
    default:
      return value;
  }
}

const isEmptyArray = (value: unknown) => isArray(value) && value.length === 0;

// matches no row, also when negated or combined, whatever the column type
const matchNone = () => ({ [Op.and]: [literal('1 = 0')] });

/** The definition of a column; those of nested objects are joined with `_`. */
function columnDefinition(fields: Indexable, column: string): any {
  if (fields.hasOwnProperty(column)) return fields[column];
  for (const name of Object.keys(fields)) {
    if (!column.startsWith(`${name}_`)) continue;
    const nested = isPlainObject(fields[name]?.type) ? fields[name].type : fields[name];
    if (!isPlainObject(nested)) continue;
    const definition = columnDefinition(nested, column.slice(name.length + 1));
    if (definition) return definition;
  }
}

const SCALAR_TYPES = ['String', 'Number', 'Boolean', 'Date', 'ObjectId'];

const isScalar = (value: unknown) =>
  isString(value) || isNumber(value) || isBoolean(value) || value instanceof Date;

/** The definition of a column that holds a list of scalars, undefined for others. */
function scalarListDefinition(schema: Indexable, column: string) {
  const definition = columnDefinition(schema.compiledFields ?? {}, column);
  const type = definition?.type ?? definition;
  if (isArray(type) && SCALAR_TYPES.includes(type[0]?.type ?? type[0])) return definition;
}

/**
 * Matches any of the alternatives, a few at a time. MariaDB refuses a large pattern, and
 * finds nothing in a list when its items times the alternatives reach about 10 million;
 * MySQL limits the time of each match.
 */
function matchAny(alternatives: string[], match: (alternatives: string[]) => Indexable) {
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let length = 0;
  for (const alternative of alternatives) {
    if (
      chunk.length === 0 ||
      chunk.length === 100 ||
      length + alternative.length > 4000
    ) {
      chunks.push((chunk = []));
      length = 0;
    }
    chunk.push(alternative);
    length += alternative.length;
  }
  return chunks.length === 1 ? match(chunks[0]) : { [Op.or]: chunks.map(match) };
}

/** Matches the lists of scalars that hold at least one of the values. */
function matchListItems(
  schema: Indexable,
  key: string,
  values: unknown[],
  dialect: string,
) {
  let items = values
    .filter(value => !isNil(value))
    .map(value => (value instanceof Date ? value.toISOString() : String(value)));
  if (items.length === 0) return matchNone();
  // literals below never hold a `$`, which starts a bind parameter in an UPDATE
  const quote = (text: string) => `'${text.replace(/'/g, "''")}'`;
  if (dialect === 'postgres') {
    // a literal gets the type of the column, which a view model does not know
    const list = items.map(item => `"${item.replace(/[\\"]/g, '\\$&')}"`).join(',');
    const text = `{${list}}`.replace(/\\/g, '\\\\').replace(/\$/g, '\\x24');
    return { [key]: { [Op.overlap]: literal(`E${quote(text)}`) } };
  }
  // see extractArrayType: `[String]` is joined with `;`, `{ type: [String] }` is JSON
  const joined = isArray(scalarListDefinition(schema, key));
  if (joined) items = items.map(encodeListItem);
  if (dialect === 'sqlite') {
    const table = `\`${schema.collectionName}\``;
    const list = `${table}.\`${key}\``;
    const text = (value: string) => quote(value).replace(/\$/g, `'||char(36)||'`);
    const ids = joined
      ? `SELECT _id FROM ${table} WHERE ` +
        items.map(i => `instr(';' || ${list} || ';', ${text(`;${i};`)}) > 0`).join(' OR ')
      : `SELECT ${table}._id FROM ${table}, json_each(${list}) AS item WHERE ` +
        `CASE WHEN item.type IN ('true', 'false') THEN item.type ` +
        `ELSE CAST(item.value AS TEXT) END IN (${items.map(text).join(', ')})`;
    return { _id: { [Op.in]: literal(`(${ids})`) } };
  }
  // a literal, since the value of a JSON column would be stringified
  const matches = (pattern: string) => {
    const text = `(?-i)${pattern}`.replace(/\\\$/g, '\\x24').replace(/\\/g, '\\\\');
    return { [key]: { [Op.regexp]: literal(quote(text)) } };
  };
  if (joined) {
    return matchAny(items.map(escapeRegExp), alternatives =>
      matches(`(?:\\A|;)(?:${alternatives.join('|')})(?:;|\\z)`),
    );
  }
  // walks the JSON text element by element, so that an item only matches a whole element
  const texts = items.map(item => escapeRegExp(JSON.stringify(item)));
  texts.push(...items.filter(item => /^[\w.+-]+$/.test(item)).map(escapeRegExp));
  const element = '(?:"(?:[^"\\\\]++|\\\\.)*+"|[^",\\[\\]]++)';
  return matchAny(texts, alternatives => {
    const item = `(?:${alternatives.join('|')})(?=[,\\]])`;
    return matches(`\\A\\[(?:(?!${item})${element}, ?)*+${item}`);
  });
}

/** The ids of the documents that have a relation, optionally to one of the given ids. */
function relationOwners(
  schema: Indexable,
  relation: string,
  related: SequelizeSchema,
  dialect: string,
  ids?: unknown[],
) {
  // the ids are rows of the join table, see extractRelations
  const quote = (name: string) => (dialect === 'postgres' ? `"${name}"` : `\`${name}\``);
  const { table, relatedKey } = joinTable(
    schema.collectionName,
    schema.name,
    relation,
    related.originalSchema.name,
  );
  let owners = `SELECT ${quote(schema.name)} FROM ${quote(table)}`;
  if (ids) {
    const list = ids.map(id => related.sequelize.escape(String(id))).join(', ');
    owners += ` WHERE ${quote(relatedKey)} IN (${list})`;
  }
  return literal(`(${owners})`);
}

/** Matches the documents with an array relation to at least one of the ids. */
function matchRelatedIds(
  schema: Indexable,
  relation: string,
  related: SequelizeSchema,
  values: unknown[],
  dialect: string,
) {
  // no id holds a `$`, which starts a bind parameter in an UPDATE
  const ids = values.filter(value => !isNil(value) && !String(value).includes('$'));
  if (ids.length === 0) return matchNone();
  return { _id: { [Op.in]: relationOwners(schema, relation, related, dialect, ids) } };
}

/** Compares a field with an empty array; a field that cannot hold one never matches. */
function matchEmptyArray(
  schema: Indexable,
  key: string,
  dialect: string,
  relations: { [key: string]: SequelizeSchema | SequelizeSchema[] },
) {
  const relation = relations?.[key];
  if (isArray(relation)) {
    return { _id: { [Op.notIn]: relationOwners(schema, key, relation[0], dialect) } };
  }
  const [column, ...path] = key.split('.');
  const definition = columnDefinition(schema.compiledFields, column);
  const type = definition?.type ?? definition;
  if (path.length > 0) {
    if (type !== 'JSON') return matchNone();
    const match = { [Op.eq]: '[]' };
    return handleEmbeddedJson(key, match, dialect) || { [key]: match };
  }
  if (!isArray(type) && type !== 'JSON') return matchNone();
  // literals, since the columns of a view model carry no usable type
  let empty = `'[]'`;
  if (dialect === 'postgres' && isArray(type)) {
    empty = `'{}'`;
  } else if (dialect !== 'postgres' && isArray(definition)) {
    // see extractArrayType: lists of scalars are joined strings, anything else is JSON
    const element = definition[0]?.type ?? definition[0];
    if (SCALAR_TYPES.includes(element)) empty = `''`;
  }
  if (dialect === 'mysql' && empty === `'[]'`) empty = `CAST('[]' AS JSON)`;
  return { [key]: { [Op.eq]: literal(empty) } };
}

/** Takes the operators off a field that is a list, and gives the conditions they mean. */
function takeListConditions(
  schema: Indexable,
  key: string,
  operators: Indexable,
  dialect: string,
  relations?: { [key: string]: SequelizeSchema | SequelizeSchema[] },
) {
  const conditions: Indexable[] = [];
  const related = relations?.[key];
  if (!isArray(related) && !scalarListDefinition(schema, key)) return conditions;
  // like $in, comparing a list with a scalar looks for it in the list
  for (const [operator, negated] of [
    ['$in', false],
    ['$nin', true],
    ['$eq', false],
    ['$ne', true],
  ] as const) {
    const value = operators[operator];
    const takesList = operator === '$in' || operator === '$nin';
    if (takesList ? !isArray(value) : !isScalar(value)) continue;
    const items = takesList ? value : [value];
    const match = isArray(related)
      ? matchRelatedIds(schema, key, related[0], items, dialect)
      : matchListItems(schema, key, items, dialect);
    conditions.push(negated ? { [Op.not]: match } : match);
    delete operators[operator];
  }
  return conditions;
}

/**
 * Splits off the operators of a field that need a condition of their own: negations, and
 * lists, since Sequelize ignores the siblings of an array column's `$in`.
 */
function parseFieldOperators(
  schema: Indexable,
  key: string,
  operators: Indexable,
  dialect: string,
  relations: {
    relations: { [key: string]: SequelizeSchema | SequelizeSchema[] };
    relationsDirectory: string[];
  },
) {
  const conditions: Indexable[] = [];
  const parse = (value: Indexable) =>
    _parseQuery(schema, { [key]: value }, dialect, relations);
  const rest = { ...operators };
  if (isEmptyArray(rest.$in)) return { conditions: [matchNone()], rest: {} };
  for (const [operator, negated] of [
    ['$eq', false],
    ['$ne', true],
  ] as const) {
    if (!isEmptyArray(rest[operator])) continue;
    const match = matchEmptyArray(schema, key, dialect, relations.relations);
    conditions.push(negated ? { [Op.not]: match } : match);
    delete rest[operator];
  }
  conditions.push(...takeListConditions(schema, key, rest, dialect, relations.relations));
  if ('$nin' in rest) {
    conditions.push({ [Op.not]: parse({ $in: rest.$nin }) });
    delete rest.$nin;
  }
  if (isPlainObject(rest.$not)) {
    const negated = parse(rest.$not);
    if (negated !== undefined) conditions.push({ [Op.not]: negated });
    delete rest.$not;
  }
  // these share a Sequelize operator with other ones, such as $exists with $ne
  for (const operator of ['$in', '$exists', '$ilike']) {
    if (!(operator in rest) || Object.keys(rest).length === 1) continue;
    conditions.push(parse({ [operator]: rest[operator] }) ?? {});
    delete rest[operator];
  }
  return { conditions, rest };
}

function _parseQuery(
  schema: Indexable,
  query: ParsedQuery,
  dialect: string,
  relations: {
    relations: { [key: string]: SequelizeSchema | SequelizeSchema[] };
    relationsDirectory: string[];
  },
  previousKey?: any, // Retain previous key for $in and $nin operators
) {
  const parsed: Indexable = isArray(query) ? [] : {};
  if (
    isString(query) ||
    isBoolean(query) ||
    isNumber(query) ||
    query instanceof Buffer ||
    query instanceof Date ||
    query === null ||
    isEmptyArray(query)
  )
    return query;
  const conditions: Indexable[] = [];
  for (const key in query) {
    if (key === '$or') {
      Object.assign(parsed, {
        [Op.or]: query[key].map((operation: ParsedQuery) =>
          _parseQuery(schema, operation, dialect, relations),
        ),
      });
    } else if (key === '$and') {
      Object.assign(parsed, {
        [Op.and]: query[key].map((operation: ParsedQuery) =>
          _parseQuery(schema, operation, dialect, relations),
        ),
      });
    } else if (key === '$regex') {
      Object.assign(parsed, { [Op.regexp]: query[key] });
    } else if (key === '$options') {
      continue;
    } else {
      let value = query[key];
      // a key inside another field is a path of its JSON value
      const isField = !key.startsWith('$') && !(previousKey && previousKey[0] !== '$');
      const isItem =
        isScalar(value) &&
        (isArray(relations.relations?.[key]) || !!scalarListDefinition(schema, key));
      if (isField && (isPlainObject(value) || isEmptyArray(value) || isItem)) {
        const operators = isPlainObject(value) ? value : { $eq: value };
        const split = parseFieldOperators(schema, key, operators, dialect, relations);
        conditions.push(...split.conditions);
        if (split.conditions.length > 0 && Object.keys(split.rest).length === 0) continue;
        value = split.rest;
      } else if (!key.startsWith('$') && isEmptyArray(value)) {
        value = '[]';
      }
      const subQuery = _parseQuery(schema, value, dialect, relations, key);
      if (subQuery === undefined) continue;
      const matched = matchOperation(
        schema,
        previousKey,
        key,
        subQuery,
        dialect,
        relations,
      );
      if (key.indexOf('$') !== -1) {
        Object.assign(parsed, matched);
        continue;
      }
      const condition: Indexable = handleRelation(
        key,
        matched,
        relations.relations,
        relations.relationsDirectory,
      ) ||
        handleEmbeddedJson(key, matched, dialect) || { [key]: matched };
      // paths of the same JSON field share its key
      if (Object.keys(condition).some(name => parsed.hasOwnProperty(name))) {
        conditions.push(condition);
      } else {
        Object.assign(parsed, condition);
      }
    }
  }
  if (conditions.length > 0) {
    Object.assign(parsed, {
      [Op.and]: [...((parsed as any)[Op.and] ?? []), ...conditions],
    });
  }
  if (
    Object.keys(parsed).length === 0 &&
    Object.getOwnPropertySymbols(parsed).length === 0
  )
    return;
  return parsed;
}

function handleRelation(
  key: string,
  value: any,
  relations: { [key: string]: SequelizeSchema | SequelizeSchema[] },
  requiredRelations: string[],
) {
  const relationKey = key.indexOf('.') !== -1 ? key.split('.')[0] : key;
  if (relations && relations[relationKey]) {
    // many-to-many relations and querying of fields other than id
    if (Array.isArray(relations[key]) || key.indexOf('.') !== -1) {
      if (requiredRelations.indexOf(key) === -1) {
        requiredRelations.push(key);
      }
      return { [`$${key}${key.indexOf('.') !== -1 ? '' : '._id'}$`]: value };
    } else {
      return { [`${key}Id`]: value };
    }
  }
}

function handleEmbeddedJson(key: string, value: any, dialect: string) {
  if (dialect === 'postgres' || key.indexOf('.') === -1) return null;
  const keyArray = key.split('.');
  // Should not be a relation or association
  // if ((relations && relations[keyArray[0]]) ||
  //   (associations && associations[keyArray[0]]))
  //   return null;
  let embeddedJson = {};
  for (let i = keyArray.length - 1; i >= 0; i--) {
    const k = i !== 0 ? `"${keyArray[i]}"` : keyArray[i];
    const v = i !== keyArray.length - 1 ? embeddedJson : value;
    embeddedJson = { [k]: v };
  }
  return embeddedJson;
}

export function parseQuery(
  schema: Indexable,
  query: ParsedQuery,
  dialect: string,
  relations: { [key: string]: SequelizeSchema | SequelizeSchema[] },
  queryOptions: { populate?: string[]; select?: string; exclude?: string[] },
  objectDotPaths: string[],
  objectDotPathMapping: { [key: string]: string },
) {
  const parsingResult: {
    query?: WhereOptions;
    requiredRelations: string[];
    attributes?: { include?: string[]; exclude?: string[] } | string[];
  } = {
    query: {},
    requiredRelations: [],
  };
  preprocessQuery(query, objectDotPaths);
  parsingResult.query = {
    ..._parseQuery(schema, query, dialect, {
      relations,
      relationsDirectory: parsingResult.requiredRelations,
    }),
  };
  // also by the path to a relation of the related schema
  const populated = Object.keys(relations).filter(relation =>
    [relation, objectDotPathMapping[relation] ?? relation].some(path =>
      queryOptions.populate?.some(p => p === path || p.startsWith(`${path}.`)),
    ),
  );
  if (queryOptions.select) {
    parsingResult.attributes = parseSelect(
      queryOptions.select,
      queryOptions.exclude || [],
      relations,
      objectDotPathMapping,
      populated,
    );
  } else {
    parsingResult.attributes = renameRelations(
      populated,
      relations,
      queryOptions.exclude ?? [],
    );
  }
  if (
    Object.keys(parsingResult.query).length === 0 &&
    Object.getOwnPropertySymbols(parsingResult.query).length === 0
  )
    parsingResult.query = undefined;
  return parsingResult;
}

function parseSelect(
  select: string,
  excludedFields: string[],
  relations: { [key: string]: SequelizeSchema | SequelizeSchema[] },
  objectDotPathMapping: { [key: string]: string },
  populated: string[],
): { exclude?: string[]; include?: string[] } | string[] {
  const include: string[] = [];
  const exclude = [...excludedFields];
  const attributes = select.split(' ').filter(attribute => attribute !== '');
  const includedRelations = [];
  let returnIncludes = false;
  const attributeCopy = cloneDeep(attributes);
  const extraAttributes = [];
  const removedIndices: string[] = [];
  for (let i = 0; i < attributeCopy.length; i++) {
    const procesingString = attributeCopy[i].replace('+', '').replace('-', '');
    for (const path in objectDotPathMapping) {
      if (objectDotPathMapping[path].indexOf(procesingString) === 0) {
        if (removedIndices.indexOf(attributeCopy[i]) === -1) {
          removedIndices.push(attributeCopy[i]);
        }
        extraAttributes.push(path);
      }
    }
  }
  for (const index of removedIndices) {
    const ind = attributes.indexOf(index);
    if (ind > -1) {
      attributes.splice(ind, 1);
    }
  }
  attributes.push(...extraAttributes);

  for (const attribute of attributes) {
    // the related document takes the place of its id
    if (populated.includes(attribute.replace(/^[+-]/, ''))) {
      returnIncludes ||= !/^[+-]/.test(attribute);
      continue;
    }
    if (attribute[0] === '+') {
      let tmp = attribute;
      if (attribute[0] === '+') {
        tmp = attribute.slice(1);
      }
      const ind = exclude.indexOf(tmp);
      if (ind > -1) {
        exclude.splice(ind, 1);
      }
      if (relations[tmp]) {
        includedRelations.push(tmp);
        if (!Array.isArray(relations[tmp])) {
          // @ts-ignore
          include.push([tmp + 'Id', tmp]);
          exclude.push(tmp + 'Id');
        }
        // a plain column is read already; MariaDB refuses a column that is listed twice
      }
    } else if (attribute[0] === '-') {
      if (relations[attribute.slice(1)]) {
        includedRelations.push(attribute.slice(1));
        if (!Array.isArray(relations[attribute.slice(1)])) {
          // @ts-ignore
          exclude.push(attribute.slice(1) + 'Id');
        }
      } else {
        exclude.push(attribute.slice(1));
      }
    } else {
      returnIncludes = true;
      const tmp = attribute;
      const ind = exclude.indexOf(tmp);
      if (ind > -1) {
        exclude.splice(ind, 1);
      }
      if (relations[tmp]) {
        includedRelations.push(tmp);
        if (!Array.isArray(relations[tmp])) {
          // @ts-ignore
          include.push([tmp + 'Id', tmp]);
        }
      } else {
        include.push(tmp);
      }
    }
  }
  return returnIncludes ? [...include] : { include, exclude };
}

export function renameRelations(
  populated: string[],
  relations: { [key: string]: SequelizeSchema | SequelizeSchema[] },
  excludedFields: string[],
): { include: string[]; exclude: string[] } {
  const include: string[] = [];
  const exclude = [...excludedFields];

  for (const relation in relations) {
    const column = relation + 'Id';
    if (Array.isArray(relations[relation]) || excludedFields.includes(column)) continue;
    exclude.push(column);
    // @ts-ignore
    if (!populated.includes(relation)) include.push([column, relation]);
  }

  return {
    include,
    exclude,
  };
}

export function parseCreateRelations(
  doc: Indexable,
  relations: { [key: string]: SequelizeSchema | SequelizeSchema[] },
) {
  for (const relation in relations) {
    const dbName = `${relation}Id`;
    if (doc.hasOwnProperty(dbName)) {
      doc[relation] = doc[dbName];
      delete doc[dbName];
    }
  }
  return doc;
}

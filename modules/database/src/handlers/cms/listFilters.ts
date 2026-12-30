import {
  ConduitModel,
  ConduitQueryParams,
  ConduitSchemaOptions,
  Indexable,
  SQLDataType,
  TYPE,
} from '@conduitplatform/grpc-sdk';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';
import { isPlainObject } from '../utils.js';

const MAX_FIELDS = 20;
const MAX_FILTERS = 8;
const MAX_VALUES = 100;
const MAX_TEXT_LENGTH = 1024;

const STANDARD_PARAMS = ['skip', 'limit', 'sort', 'populate', 'scope'];
// GraphQL uses `params` itself
const RESERVED_PARAMS = [...STANDARD_PARAMS, 'params'];

const EQUAL = { '': '$eq' };
const LIST = { ...EQUAL, _in: '$in' };
const RANGE = { ...LIST, _gt: '$gt', _gte: '$gte', _lt: '$lt', _lte: '$lte' };
/** The operators of each type that can be filtered, by the suffix of their parameter. */
const OPERATORS: { [type: string]: { [suffix: string]: string } } = {
  [TYPE.String]: LIST,
  [TYPE.Number]: RANGE,
  [TYPE.Boolean]: EQUAL,
  [TYPE.Date]: RANGE,
  [TYPE.ObjectId]: LIST,
  [TYPE.Relation]: LIST,
};

type FilterableSchema = {
  fields: ConduitModel;
  compiledFields?: ConduitModel;
  modelOptions: ConduitSchemaOptions;
};

type Filter = { field: string; operator: string; type: string; definition: Indexable };

/** The fields that clients may filter by. `null` is off, an empty list allows none. */
export function getFilterableFields(modelOptions: ConduitSchemaOptions): string[] | null {
  const fields = modelOptions.conduit?.cms?.crudOperations?.read?.filterableFields;
  return fields == null ? null : Array.isArray(fields) ? fields : [];
}

function definitionOf(schema: FilterableSchema, field: string): Indexable | undefined {
  const fields: Indexable = schema.compiledFields ?? schema.fields;
  if (Object.prototype.hasOwnProperty.call(fields, field)) {
    const definition = fields[field];
    return isPlainObject(definition) ? definition : { type: definition };
  }
  // added to every schema
  if (field === '_id') return { type: TYPE.ObjectId };
  const isTimestamp = field === 'createdAt' || field === 'updatedAt';
  if (isTimestamp && schema.modelOptions.timestamps !== false) return { type: TYPE.Date };
}

function isFilterable(schema: FilterableSchema, field: string, definition: Indexable) {
  if (definition.select === false || field.endsWith('SourceHash')) return false;
  if (definition.sqlType === SQLDataType.TIME) return false;
  if (field === '_id') {
    // not a column in a SQL table that has a primary key of its own
    const fields = Object.values(schema.compiledFields ?? schema.fields);
    if (fields.some(other => (other as Indexable)?.primaryKey)) return false;
  }
  return typeof definition.type === 'string' && definition.type in OPERATORS;
}

/** The filter of each query parameter, and what is wrong with the fields that have none. */
function readFilters(schema: FilterableSchema, fields: string[]) {
  const filters = new Map<string, Filter>();
  const problems = new Map<string, string>();
  for (const field of fields) {
    const definition = definitionOf(schema, field);
    if (!definition) {
      problems.set(field, 'does not exist');
      continue;
    }
    if (!isFilterable(schema, field, definition)) {
      problems.set(field, 'cannot be used in a filter');
      continue;
    }
    const { type } = definition;
    const parameters = Object.entries(OPERATORS[type]).map(
      ([suffix, operator]) =>
        [field + suffix, { field, operator, type, definition }] as const,
    );
    const taken = parameters.find(
      ([name]) => filters.has(name) || RESERVED_PARAMS.includes(name),
    );
    if (taken) {
      problems.set(field, `needs the query parameter '${taken[0]}', which is taken`);
      continue;
    }
    for (const [name, filter] of parameters) filters.set(name, filter);
  }
  return { filters, problems };
}

/** Rejects a list sent for a schema when it has a field that cannot be used. */
export function assertFilterableFields(schema: FilterableSchema, fields: unknown) {
  const reject = (message: string) => {
    throw new ModuleError({ ...errors.SCHEMA_OPTIONS_INVALID, message });
  };
  if (!Array.isArray(fields) || fields.some(field => typeof field !== 'string')) {
    return reject("'filterableFields' must be a list of field names, or null");
  }
  if (fields.length > MAX_FIELDS) {
    return reject(`'filterableFields' accepts at most ${MAX_FIELDS} fields`);
  }
  const [problem] = readFilters(schema, fields).problems;
  if (problem) reject(`Filterable field '${problem[0]}' ${problem[1]}`);
}

/** The fields of a stored list that can still be used. */
export function keepFilterableFields(schema: FilterableSchema, fields: string[]) {
  const { problems } = readFilters(schema, fields);
  return { kept: fields.filter(field => !problems.has(field)), problems };
}

/** The query parameters of the list route. Values are text, and are converted here. */
export function filterParams(schema: FilterableSchema): ConduitQueryParams {
  const params: Indexable = {};
  const { filters } = readFilters(schema, getFilterableFields(schema.modelOptions) ?? []);
  for (const [name, { field, operator, type }] of filters) {
    params[name] = {
      type: operator === '$in' ? [TYPE.String] : TYPE.String,
      description: `Filter: ${operator.slice(1)} on '${field}' (${type})`,
    };
  }
  return params;
}

const invalid = (message: string) =>
  new ModuleError({ ...errors.LIST_FILTER_INVALID, message });

const isBlank = (value: unknown) => typeof value !== 'string' || value.trim() === '';

function toText(value: string, { definition }: Filter) {
  if (value.length > MAX_TEXT_LENGTH) {
    return new Error(`must have at most ${MAX_TEXT_LENGTH} characters`);
  }
  // Postgres refuses it
  if (value.includes('\0')) return new Error('must not contain a null character');
  const { enum: allowed } = definition;
  if (Array.isArray(allowed) && !allowed.includes(value)) {
    return new Error('must be one of the values of the field');
  }
  return value;
}

function toNumber(value: string, { definition }: Filter, engine: string) {
  const number = Number(value);
  if (
    !/^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(value) ||
    Math.abs(number) > Number.MAX_SAFE_INTEGER
  ) {
    return new Error('must be a number');
  }
  // the column has 4 bytes there, and would not equal the number that was stored
  const isFloat = !definition.sqlType || definition.sqlType === SQLDataType.FLOAT;
  return isFloat && ['mysql', 'mariadb'].includes(engine) ? Math.fround(number) : number;
}

function toDate(value: string) {
  const [, day] =
    /^(\d{4}-\d\d-\d\d)(T\d\d:\d\d(:\d\d(\.\d{1,3})?)?(Z|[+-]\d\d:\d\d))?$/.exec(value) ??
    [];
  const isDay = (text: string) => {
    const date = new Date(`${text}T00:00:00Z`);
    // 30 February would be 2 March
    return !isNaN(date.getTime()) && date.toISOString().startsWith(text);
  };
  const date = new Date(value);
  const year = date.getUTCFullYear();
  if (!day || !isDay(day) || !(year >= 1 && year <= 9999)) {
    return new Error('must be a date, like 2026-01-31 or 2026-01-31T09:30:00Z');
  }
  return date;
}

function toId(value: string, _: Filter, engine: string) {
  const format =
    engine === 'MongoDB' ? /^[\da-f]{24}$/i : /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;
  // MariaDB and SQLite compare the text
  return format.test(value) ? value.toLowerCase() : new Error('must be an id');
}

function toBoolean(value: string) {
  if (value === 'true' || value === 'false') return value === 'true';
  return new Error('must be true or false');
}

const CONVERT: {
  [type: string]: (
    value: string,
    filter: Filter,
    engine: string,
  ) => string | number | boolean | Date | Error;
} = {
  [TYPE.String]: toText,
  [TYPE.Number]: toNumber,
  [TYPE.Boolean]: toBoolean,
  [TYPE.Date]: toDate,
  [TYPE.ObjectId]: toId,
  [TYPE.Relation]: toId,
};

/**
 * The query for the filters of a request. It names only fields that the schema lists, and
 * holds only converted values, so a client cannot send operators.
 */
export function buildFilter(
  schema: FilterableSchema,
  engine: string,
  params: Indexable,
): Indexable {
  const fields = getFilterableFields(schema.modelOptions);
  if (!fields) return {};
  const { filters } = readFilters(schema, fields);
  const query: Indexable = {};
  const names = Object.keys(params).filter(
    name => params[name] !== undefined && !STANDARD_PARAMS.includes(name),
  );
  // the router may still have the route from before the list changed
  const unknown = names.find(name => !filters.has(name));
  if (unknown) throw invalid(`Filtering by '${unknown}' is not allowed`);
  if (names.length > MAX_FILTERS) {
    throw invalid(`A request accepts at most ${MAX_FILTERS} filters`);
  }
  for (const name of names) {
    const filter = filters.get(name)!;
    const convert = (value: string) => {
      const converted = CONVERT[filter.type](value, filter, engine);
      if (converted instanceof Error) {
        throw invalid(`Filter '${name}' ${converted.message}`);
      }
      return converted;
    };
    const value = params[name];
    query[filter.field] ??= {};
    if (filter.operator === '$in') {
      // on SQL an empty list used to match everything
      if (!Array.isArray(value) || value.length === 0 || value.some(isBlank)) {
        throw invalid(`Filter '${name}' needs at least one value and no blank values`);
      }
      if (value.length > MAX_VALUES) {
        throw invalid(`Filter '${name}' accepts at most ${MAX_VALUES} values`);
      }
      query[filter.field].$in = value.map(convert);
      continue;
    }
    if (isBlank(value)) throw invalid(`Filter '${name}' needs a value`);
    query[filter.field][filter.operator] = convert(value);
  }
  return query;
}

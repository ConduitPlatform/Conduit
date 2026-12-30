import { Indexable, TYPE } from '@conduitplatform/grpc-sdk';
import { ModuleError } from '@conduitplatform/module-tools';
import { isEmpty, isNil, isPlainObject } from 'lodash-es';
import { errors } from '../errors.js';
import type { Functions } from '../models/index.js';

/** The admin panel before 0.17.0-alpha.15 wrote types and parameters in its own way. */
const PANEL_TYPES: Record<string, TYPE> = {
  string: TYPE.String,
  number: TYPE.Number,
  boolean: TYPE.Boolean,
  objectId: TYPE.ObjectId,
  date: TYPE.Date,
  json: TYPE.JSON,
};

// 'Object' and 'Array' are read as any object and any list
const KNOWN_TYPES = new Set<string>([...Object.values(TYPE), 'Object', 'Array']);

interface PanelParam {
  required?: boolean;
  isArray?: boolean;
  params?: { name?: string; type: string };
}

/** The parameters of a route, undefined if there are none. */
export function readParams<T extends object>(stored?: T | PanelParam[]): T | undefined {
  if (!Array.isArray(stored)) return isEmpty(stored) ? undefined : stored;
  const params: Indexable = {};
  for (const { params: param, isArray, required } of stored as PanelParam[]) {
    if (!param?.name) continue;
    const type = PANEL_TYPES[param.type] ?? param.type;
    params[param.name] = {
      type: isArray ? [type] : type,
      required: required === true,
    };
  }
  return isEmpty(params) ? undefined : (params as T);
}

/** What a request function returns: without a definition, whatever it answers. */
export function readReturns(stored?: Indexable | string | null): Indexable | string {
  if (isNil(stored) || (isPlainObject(stored) && isEmpty(stored))) return TYPE.String;
  if (typeof stored === 'string') return stored;
  const { name, type, ...others } = stored;
  return isEmpty(others) && typeof name === 'string' && Object.hasOwn(PANEL_TYPES, type)
    ? { [name]: PANEL_TYPES[type] }
    : stored;
}

type UsedType = { field: string; type: string };

function usedTypes(definition: unknown, field: string): UsedType[] {
  if (typeof definition === 'string') return [{ field, type: definition }];
  if (Array.isArray(definition)) return usedTypes(definition[0], field);
  if (!isPlainObject(definition)) return [];
  const { type, model } = definition as Indexable;
  if (type === TYPE.Relation) return usedTypes(model, field);
  if (type) return usedTypes(type, field);
  return fieldTypes(definition as Indexable, field);
}

const fieldTypes = (fields: Indexable, parent?: string): UsedType[] =>
  Object.entries(fields).flatMap(([name, definition]) =>
    usedTypes(definition, parent ? `${parent}.${name}` : name),
  );

/** Refuses types that do not exist, which the router could not serve in GraphQL. */
export async function assertKnownTypes(
  { inputs, returns }: Partial<Pick<Functions, 'inputs' | 'returns'>>,
  schemaNames: () => Promise<string[]>,
) {
  const answer = readReturns(returns);
  const unknown = [
    ...(typeof answer === 'string' ? usedTypes(answer, 'returns') : fieldTypes(answer)),
    ...[inputs?.bodyParams, inputs?.queryParams, inputs?.urlParams].flatMap(params =>
      fieldTypes(readParams(params) ?? {}),
    ),
  ].filter(({ type }) => !KNOWN_TYPES.has(type));
  if (unknown.length === 0) return;
  const schemas = await schemaNames();
  const wrong = unknown.find(({ type }) => !schemas.includes(type));
  if (!wrong) return;
  throw new ModuleError({
    ...errors.FUNCTION_TYPE_UNKNOWN,
    message: `Unknown type '${wrong.type}' of '${wrong.field}'. Use ${Object.values(TYPE).join(', ')} or the name of a schema.`,
  });
}

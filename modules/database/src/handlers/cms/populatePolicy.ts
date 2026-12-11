import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';
import { isPlainObject } from '../utils.js';

export interface PopulateSchemaInfo {
  name: string;
  ownerModule?: string;
  fields: Record<string, unknown>;
  modelOptions?: {
    conduit?: {
      authorization?: { enabled?: boolean };
      cms?: {
        enabled?: boolean;
        crudOperations?: { read?: { enabled?: boolean; authenticated?: boolean } };
      };
    };
  };
}

export interface PopulatePolicyContext {
  resolveSchema: (name: string) => PopulateSchemaInfo | undefined;
  allowedModuleSchemas?: readonly string[];
  authenticated: boolean;
}

const NON_FIELD_KEYS = new Set([
  'type',
  'model',
  'enum',
  'default',
  'required',
  'select',
]);

function invalid(message: string): never {
  throw new ModuleError({ ...errors.POPULATE_INVALID, message });
}

type FieldTarget =
  | { kind: 'relation'; model: string }
  | { kind: 'nested'; fields: Record<string, unknown> }
  | { kind: 'other' };

function describeField(field: unknown): FieldTarget {
  if (Array.isArray(field)) {
    return field.length > 0 ? describeField(field[0]) : { kind: 'other' };
  }
  if (!isPlainObject(field)) {
    return { kind: 'other' };
  }
  if (field.type === 'Relation' || typeof field.model === 'string') {
    return typeof field.model === 'string'
      ? { kind: 'relation', model: field.model }
      : { kind: 'other' };
  }
  if ('type' in field) {
    const inner = field.type;
    if (Array.isArray(inner) || isPlainObject(inner)) {
      return describeField(inner);
    }
    return { kind: 'other' };
  }
  // nested object definition: every key is a sub-field
  const keys = Object.keys(field);
  if (keys.length > 0 && !keys.every(key => NON_FIELD_KEYS.has(key))) {
    return { kind: 'nested', fields: field };
  }
  return { kind: 'other' };
}

function assertTargetPopulatable(
  target: PopulateSchemaInfo | undefined,
  modelName: string,
  path: string,
  context: PopulatePolicyContext,
) {
  if (!target) {
    invalid(`Failed populating '${path}'`);
  }
  const conduit = target.modelOptions?.conduit;
  if (target.ownerModule && target.ownerModule !== 'database') {
    if (!(context.allowedModuleSchemas ?? []).includes(modelName)) {
      invalid(`Populating '${path}' is not permitted`);
    }
    return;
  }
  const read = conduit?.cms?.crudOperations?.read;
  if (!conduit?.cms?.enabled || !read?.enabled || conduit.authorization?.enabled) {
    invalid(`Populating '${path}' is not permitted`);
  }
  if (read.authenticated && !context.authenticated) {
    throw new ModuleError(errors.RESOURCE_ACCESS_DENIED);
  }
}

export function assertPopulateAllowed(
  populate: readonly string[] | undefined | null,
  root: PopulateSchemaInfo,
  context: PopulatePolicyContext,
): void {
  if (!populate || populate.length === 0) return;
  for (const raw of populate) {
    const path = String(raw).trim();
    if (!path) invalid('Populate path cannot be empty');
    let fields: Record<string, unknown> = root.fields;
    let relationReached = false;
    for (const segment of path.split('.')) {
      if (!Object.prototype.hasOwnProperty.call(fields, segment)) {
        invalid(`Failed populating '${path}'`);
      }
      const field = describeField(fields[segment]);
      if (field.kind === 'nested') {
        fields = field.fields;
        relationReached = false;
        continue;
      }
      if (field.kind !== 'relation') {
        invalid(`Failed populating '${path}'`);
      }
      const target = context.resolveSchema(field.model);
      assertTargetPopulatable(target, field.model, path, context);
      fields = target!.fields;
      relationReached = true;
    }
    if (!relationReached) {
      invalid(`Failed populating '${path}'`);
    }
  }
}

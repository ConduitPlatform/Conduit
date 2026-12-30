import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';
import { isHidden, isPlainObject } from '../utils.js';

export interface PopulateSchemaInfo {
  name: string;
  fields: Record<string, unknown>;
  /** `fields` plus the extension fields other modules added; set once the schema is compiled. */
  compiledFields?: Record<string, unknown>;
}

// extension fields (e.g. one module's field on User) only exist in `compiledFields`
const populatableFields = (schema: PopulateSchemaInfo) =>
  schema.compiledFields ?? schema.fields;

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

export function assertPopulateAllowed(
  populate: readonly string[] | undefined | null,
  root: PopulateSchemaInfo,
  resolveSchema: (name: string) => PopulateSchemaInfo | undefined,
): void {
  if (!populate || populate.length === 0) return;
  for (const raw of populate) {
    const path = String(raw).trim();
    if (!path) invalid('Populate path cannot be empty');
    let fields: Record<string, unknown> = populatableFields(root);
    let relationReached = false;
    for (const segment of path.split('.')) {
      if (!Object.prototype.hasOwnProperty.call(fields, segment)) {
        invalid(`Failed populating '${path}'`);
      }
      if (isHidden(fields[segment])) invalid(`Failed populating '${path}'`);
      const field = describeField(fields[segment]);
      if (field.kind === 'nested') {
        fields = field.fields;
        relationReached = false;
        continue;
      }
      if (field.kind !== 'relation') {
        invalid(`Failed populating '${path}'`);
      }
      const target = resolveSchema(field.model);
      if (!target) invalid(`Failed populating '${path}'`);
      fields = populatableFields(target);
      relationReached = true;
    }
    if (!relationReached) {
      invalid(`Failed populating '${path}'`);
    }
  }
}

import { isObject, isPlainObject } from 'lodash-es';
import type { Indexable } from '@conduitplatform/grpc-sdk';
import { Doc, Schema } from '../interfaces/index.js';

/** Whether a field has `select: false`, which lists can declare on their items. */
function isHidden(field: any): boolean {
  if (Array.isArray(field)) return isHidden(field[0]);
  if (!isPlainObject(field)) return false;
  return field.select === false || (Array.isArray(field.type) && isHidden(field.type));
}

/** What an object or a list of objects has, declared directly or in `type`. */
function describe(definition: any): { fields?: Indexable; related?: string } {
  let nested = definition;
  while (Array.isArray(nested) || (isPlainObject(nested) && isObject(nested.type))) {
    nested = Array.isArray(nested) ? nested[0] : nested.type;
  }
  if (!isPlainObject(nested)) return {};
  if (nested.type === 'Relation') return { related: nested.model };
  return typeof nested.type === 'string' ? {} : { fields: nested };
}

/**
 * A document as clients may see it. The databases leave out hidden fields at the top, but
 * not always hidden groups, and those in groups, in lists and in populated relations.
 */
export function withoutHiddenFields(model: Schema, document: Doc): Doc {
  const plain = typeof document?.toObject === 'function' ? document.toObject() : document;
  return omitHidden(plain, fieldsOf(model), name => {
    const related = model.adapter.models[name] as Schema | undefined;
    return related && fieldsOf(related);
  });
}

const fieldsOf = (model: Schema): Indexable => {
  const { compiledFields, fields } = model.originalSchema as Indexable;
  return compiledFields ?? fields;
};

function omitHidden(
  value: any,
  fields: Indexable,
  fieldsOfRelated: (schemaName: string) => Indexable | undefined,
): any {
  if (Array.isArray(value)) {
    return value.map(item => omitHidden(item, fields, fieldsOfRelated));
  }
  // not the id of a relation that is not populated
  if (!isPlainObject(value)) return value;
  const visible: Indexable = { ...value };
  for (const [name, definition] of Object.entries(fields)) {
    if (!Object.prototype.hasOwnProperty.call(visible, name)) continue;
    const { fields: nested, related } = describe(definition);
    // clients of 0.16 can open hidden relations with `populate`
    if (!related && isHidden(definition)) {
      delete visible[name];
      continue;
    }
    if (typeof visible[name] !== 'object') continue;
    const inner = nested ?? (related && fieldsOfRelated(related));
    if (inner) visible[name] = omitHidden(visible[name], inner, fieldsOfRelated);
  }
  return visible;
}

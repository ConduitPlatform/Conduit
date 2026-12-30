import { isEqual, isNil, isObject, isPlainObject } from 'lodash-es';
import type { Indexable } from '@conduitplatform/grpc-sdk';
import { isHidden } from '../handlers/utils.js';

type Fields = Record<string, unknown>;
type Definition = { fields?: Fields; related?: string };

/** What an object or a list of objects has, declared directly or in `type`. */
function describe(definition: unknown): Definition {
  let nested = definition as Indexable;
  while (Array.isArray(nested) || (isPlainObject(nested) && isObject(nested.type))) {
    nested = Array.isArray(nested) ? nested[0] : nested.type;
  }
  if (!isPlainObject(nested)) return {};
  if (nested.type === 'Relation') return { related: nested.model };
  return typeof nested.type === 'string' ? {} : { fields: nested };
}

/**
 * A document as clients may see it. The databases leave out hidden fields at the top, but
 * not always those in groups, in lists and in populated relations.
 */
export function omitHiddenFields(
  value: any,
  fields: Fields,
  fieldsOf: (schemaName: string) => Fields | undefined,
): any {
  if (Array.isArray(value)) {
    return value.map(item => omitHiddenFields(item, fields, fieldsOf));
  }
  // not the id of a relation that is not populated
  if (!isPlainObject(value)) return value;
  const visible: Indexable = { ...value };
  for (const [name, definition] of Object.entries(fields)) {
    if (!Object.hasOwn(visible, name)) continue;
    if (isHidden(definition)) {
      delete visible[name];
      continue;
    }
    if (typeof visible[name] !== 'object') continue;
    const { fields: nested, related } = describe(definition);
    const inner = nested ?? (related && fieldsOf(related));
    if (inner) visible[name] = omitHiddenFields(visible[name], inner, fieldsOf);
  }
  return visible;
}

export function hasHiddenFields(fields: Fields): boolean {
  return Object.values(fields).some(
    definition => isHidden(definition) || hidesInside(definition),
  );
}

function hidesInside(definition: unknown): boolean {
  const { fields } = describe(definition);
  return fields !== undefined && hasHiddenFields(fields);
}

export function isHiddenPath(fields: Fields, path: string): boolean {
  const [name, ...rest] = path.split('.');
  if (isHidden(fields[name])) return true;
  const nested = rest.length > 0 && describe(fields[name]).fields;
  return nested ? isHiddenPath(nested, rest.join('.')) : false;
}

/** Whether a change of these fields can erase hidden values that are next to them. */
export function changesHiddenValues(changes: Indexable, fields: Fields): boolean {
  return Object.keys(changes).some(
    name => !isHidden(fields[name]) && hidesInside(fields[name]),
  );
}

/**
 * Adds the hidden values that are stored to what replaces them, since whoever sent it did
 * not see them. With `partial`, fields that were not sent stay as they are and are left out.
 */
export function keepHiddenValues(
  sent: Indexable,
  stored: Indexable,
  fields: Fields,
  partial = false,
): Indexable {
  const kept = { ...sent };
  for (const [name, definition] of Object.entries(fields)) {
    const value = stored[name];
    const missing = sent[name] === undefined;
    if (isNil(value) || (missing && partial)) continue;
    if (isHidden(definition)) {
      if (missing) kept[name] = value;
      continue;
    }
    if (!hidesInside(definition)) continue;
    const inside = keepInside(sent[name], value, describe(definition).fields!);
    if (inside !== undefined && inside !== sent[name]) kept[name] = inside;
  }
  return kept;
}

/** The same for the value of a group or list: what was sent, if nothing can be added. */
function keepInside(sent: unknown, stored: unknown, fields: Fields): unknown {
  if (Array.isArray(stored)) {
    return Array.isArray(sent) ? keepInItems(sent, stored, fields) : sent;
  }
  const missing = sent === undefined;
  if (!isPlainObject(stored) || !(missing || isPlainObject(sent))) return sent;
  const group = keepHiddenValues((sent ?? {}) as Indexable, stored as Indexable, fields);
  return missing && Object.keys(group).length === 0 ? undefined : group;
}

/** The items have no order to rely on: they are the same with the same id or content. */
function keepInItems(sent: any[], stored: any[], fields: Fields) {
  const left = stored.filter(item => isPlainObject(item));
  const take = (same: (item: Indexable) => boolean) => {
    const index = left.findIndex(same);
    return index < 0 ? undefined : left.splice(index, 1)[0];
  };
  const isItem = (item: unknown) => isPlainObject(item);
  const byId = sent.map(item =>
    isItem(item) && !isNil(item._id)
      ? take(other => String(other._id) === String(item._id))
      : undefined,
  );
  return sent.map((item, i) => {
    if (!isItem(item)) return item;
    const content = isNil(item._id) && comparable(item, fields);
    const match =
      byId[i] ?? (content && take(o => isEqual(comparable(o, fields), content)));
    return match ? keepHiddenValues(item, match, fields) : item;
  });
}

/** An item as JSON, without what clients do not see or do not have to send. */
function comparable(item: Indexable, fields: Fields) {
  const { _id, ...content } = omitHiddenFields(item, fields, () => undefined);
  return JSON.parse(JSON.stringify(content, (_, value) => value ?? undefined));
}

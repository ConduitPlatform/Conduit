import { ConduitModel, Indexable } from '@conduitplatform/grpc-sdk';
import { cloneDeep, isArray, isObject, pickBy } from 'lodash-es';

export interface RelationType {
  type: 'Relation';
  model: string;
  required?: boolean;
  select?: boolean;
}

export function extractRelations(ogSchema: ConduitModel, schema: any) {
  const extracted: { [key: string]: RelationType | RelationType[] } = {};
  for (const key of Object.keys(schema)) {
    if (isArray(schema[key])) {
      const arrayField = schema[key];
      if (arrayField[0] !== null && typeof arrayField[0] === 'object') {
        if (arrayField[0].hasOwnProperty('type') && arrayField[0].type === 'Relation') {
          extracted[key] = [{ ...arrayField[0] }];
          delete schema[key];
          delete ogSchema[key];
        }
      }
    } else if (schema[key].hasOwnProperty('type') && isArray(schema[key].type)) {
      const arrayField = schema[key].type;
      if (arrayField[0] !== null && typeof arrayField[0] === 'object') {
        if (arrayField[0].hasOwnProperty('type') && arrayField[0].type === 'Relation') {
          extracted[key] = [{ ...arrayField[0] }];
          delete schema[key];
          delete ogSchema[key];
        }
      }
    } else if (isObject(schema[key])) {
      // @ts-expect-error
      if (schema[key].hasOwnProperty('type') && schema[key].type === 'Relation') {
        // @ts-expect-error
        extracted[key] = { ...schema[key] };
        delete schema[key];
        delete ogSchema[key];
      }
    }
  }
  return extracted;
}

export function convertObjectToDotNotation(
  schema: any,
  resSchema: any,
  keyMapping: any = {},
  parentKey: string | null = null,
  prefix: string = '',
  separator: string = '_',
) {
  for (const key of Object.keys(schema)) {
    if (!isArray(schema[key]) && isObject(schema[key])) {
      const extraction = extractObjectType(schema[key]);
      if (!extraction.hasOwnProperty('type')) {
        const newParentKey = parentKey ? `${parentKey}.${key}` : key;
        const newPrefix = prefix ? `${prefix}${separator}${key}` : key;
        convertObjectToDotNotation(
          extraction,
          resSchema,
          keyMapping,
          newParentKey,
          newPrefix,
          separator,
        );

        // Remove the original key from resSchema
        if (prefix) {
          delete resSchema[`${prefix}${separator}${key}`];
        } else {
          delete resSchema[key];
        }
      } else {
        const newKey = prefix ? `${prefix}${separator}${key}` : key;
        resSchema[newKey] = extraction;
        if (parentKey || prefix) {
          keyMapping[newKey] = {
            parentKey: parentKey || prefix,
            childKey: key,
          };
        }
      }
    } else {
      const newKey = prefix ? `${prefix}${separator}${key}` : key;
      resSchema[newKey] = schema[key];
      if (parentKey || prefix) {
        keyMapping[newKey] = {
          parentKey: parentKey || prefix,
          childKey: key,
        };
      }
    }
  }
}

function extractObjectType(objectField: Indexable): Indexable {
  if (objectField.hasOwnProperty('type')) {
    if (isArray(objectField.type)) {
      return objectField;
    } else if (isObject(objectField.type)) {
      return objectField.type;
    } else {
      return objectField;
    }
  } else {
    return objectField;
  }
}

/** The fields by the names of their columns, nested ones included. */
export function flattenFields(fields: ConduitModel): Indexable {
  const all: Indexable = cloneDeep(fields);
  convertObjectToDotNotation(fields, all);
  return all;
}

/** The schema that each relation of the fields points to, nested ones included. */
export function relationTargets(fields: ConduitModel): Record<string, string> {
  // the fields can be invalid still, for example null
  const flat = pickBy(flattenFields(fields), isObject);
  const relations = extractRelations(cloneDeep(flat) as ConduitModel, flat);
  return Object.fromEntries(
    Object.entries(relations).map(([key, value]) => [key, [value].flat()[0].model]),
  );
}

/** The schemas that the relations of the fields point to, nested ones included. */
export function relatedSchemaNames(fields: ConduitModel): string[] {
  return [...new Set(Object.values(relationTargets(fields)))];
}

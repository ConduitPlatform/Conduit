import { Indexable } from '@conduitplatform/grpc-sdk';
import { ConduitDatabaseSchema, Fields } from '../../interfaces/index.js';
import { isArray, isEqual, isNil, isPlainObject, isString } from 'lodash-es';
import { DataTypes } from 'sequelize';
import { assertSafeVectorFieldChange } from './vectorField.js';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';

const itemDefinition = (item: any) =>
  isString(item?.type) && item.type !== 'Relation' ? item.type : item;

/** `'String'` and `['String']` as `{ type: ... }`, so that both forms compare alike. */
function objectForm(field: any) {
  if (isString(field)) return { type: field };
  if (isArray(field)) return { type: field.map(itemDefinition) };
  if (isArray(field?.type)) return { ...field, type: field.type.map(itemDefinition) };
  return field;
}

/*
 * Validates schema compiled fields for type changes.
 *
 * `compareShorthand` also refuses a change to a type written in the shorthand form, which
 * is what an import asks for. Edits and registrations of modules are accepted with such a
 * change, and refusing it would stop a module from starting.
 */
export function validateFieldChanges(
  oldSchema: ConduitDatabaseSchema,
  newSchema: ConduitDatabaseSchema,
  compareShorthand: boolean = false,
) {
  validateSchemaFields(
    oldSchema.compiledFields,
    newSchema.compiledFields,
    compareShorthand ? objectForm : field => field,
  );
  return newSchema;
}

function validateSchemaFields(
  oldSchemaFields: Indexable,
  newSchemaFields: Indexable,
  read: (field: any) => any,
) {
  const tempObj: Fields = {};

  Object.keys(oldSchemaFields).forEach(key => {
    const oldField = read(oldSchemaFields[key]);
    const newField = read(newSchemaFields?.[key]);
    if (!oldField.type && !isString(oldField) && !isArray(oldField)) {
      // a type in place of the nested fields leaves their columns as they are
      if (!isNil(newField) && !isPlainObject(newField)) return;
      tempObj[key] = validateSchemaFields(oldField, newField, read);
    } else {
      const oldType = oldField.type ?? oldField;
      if (isNil(newSchemaFields)) return;
      const newType = newField?.type ?? null;
      if (!newType) return;
      assertSafeVectorFieldChange(key, oldField, newField);
      if (oldType === DataTypes.JSONB && newType === 'JSON') return;
      if (isArray(oldType) && isArray(newType)) {
        if (typeof oldType[0] === 'object') {
          validateObject(oldType[0], newType[0], read);
        } else if (JSON.stringify(oldType[0]) !== JSON.stringify(newType[0]))
          throw new ModuleError({
            ...errors.SCHEMA_FIELD_CHANGE_FORBIDDEN,
            message: 'Invalid schema types',
          });
      } else if (typeof oldType === 'object') {
        validateObject(oldType, newType, read);
      } else if (!isEqual(oldType, newType)) {
        // TODO: Support schema field type migration
        throw new ModuleError({
          ...errors.SCHEMA_FIELD_CHANGE_FORBIDDEN,
          message: 'Invalid schema types',
        });
      }
    }
  });
  return newSchemaFields;
}

function validateObject(oldType: any, newType: any, read: (field: any) => any) {
  if (!oldType.hasOwnProperty('type') && !newType.hasOwnProperty('type')) {
    validateSchemaFields(oldType, newType, read);
  }
  if (JSON.stringify(oldType[0]) !== JSON.stringify(newType[0]))
    throw new ModuleError({
      ...errors.SCHEMA_FIELD_CHANGE_FORBIDDEN,
      message: 'Invalid schema types',
    });
}

import {
  ConduitSchema,
  Indexable,
  SQLDataType,
  UntypedArray,
} from '@conduitplatform/grpc-sdk';
import { DataTypes } from 'sequelize';
import { cloneDeep, isArray, isNil, isObject } from 'lodash-es';
import {
  checkDefaultValue,
  convertModelOptionsIndexes,
  convertSchemaFieldIndexes,
  extractFieldProperties,
  liftSqlScalarRelationFieldIndexes,
} from '../../utils/index.js';
import { decodeList, encodeList } from '../utils/textList.js';
import { sqlDataTypeMap } from '../utils/sqlTypeMap.js';
import {
  convertObjectToDotNotation,
  extractRelations,
  RelationType,
} from '../utils/extractors/index.js';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../../errors.js';

/**
 * This function should take as an input a JSON schema and convert it to the sequelize equivalent
 * @param jsonSchema
 */
export function sqlSchemaConverter(
  jsonSchema: ConduitSchema,
  dialect: 'mysql' | 'mariadb' | 'sqlite' = 'mysql',
): [
  ConduitSchema,
  {
    [key: string]: { parentKey: string; childKey: string };
  },
  { [key: string]: RelationType | RelationType[] },
] {
  let copy = cloneDeep(jsonSchema);
  if (copy.fields.hasOwnProperty('_id')) {
    delete copy.fields['_id'];
  }
  copy = liftSqlScalarRelationFieldIndexes(copy);
  if (copy.modelOptions.indexes) {
    copy = convertModelOptionsIndexes(copy, dialect);
  }
  const objectPaths: any = {};
  convertObjectToDotNotation(jsonSchema.fields, copy.fields, objectPaths);
  const secondaryCopy = cloneDeep(copy.fields);
  const extractedRelations = extractRelations(secondaryCopy, copy.fields);
  copy = convertSchemaFieldIndexes(copy, dialect);
  const indexed = new Set(
    (copy.modelOptions.indexes ?? []).flatMap(index =>
      (index.fields as (string | { name: string })[]).map(field =>
        typeof field === 'string' ? field : field.name,
      ),
    ),
  );
  iterDeep(secondaryCopy, copy.fields, indexed);
  return [copy, objectPaths, extractedRelations];
}

function extractType(type: string, sqlType?: SQLDataType) {
  if (sqlType) {
    const expectedType = sqlDataTypeMap.get(sqlType);
    if (expectedType && type !== expectedType) {
      throw new ModuleError({
        ...errors.SCHEMA_FIELDS_INVALID,
        message: `Invalid data type for SQL data type ${sqlType}: expected ${expectedType}, but got ${type}`,
      });
    }
  }
  switch (type) {
    case 'String':
      if (sqlType === SQLDataType.CHAR) {
        return DataTypes.CHAR;
      } else if (sqlType === SQLDataType.VARCHAR) {
        return DataTypes.STRING;
      } else if (sqlType === SQLDataType.TEXT) {
        return DataTypes.TEXT;
      } else {
        return DataTypes.STRING;
      }
    case 'Number':
      if (sqlType === SQLDataType.BIGINT) {
        return DataTypes.BIGINT;
      } else if (sqlType === SQLDataType.INT) {
        return DataTypes.INTEGER;
      } else if (sqlType === SQLDataType.FLOAT) {
        return DataTypes.FLOAT;
      } else if (sqlType === SQLDataType.DOUBLE) {
        return DataTypes.DOUBLE;
      } else if (sqlType === SQLDataType.DECIMAL) {
        return DataTypes.DECIMAL;
      } else {
        return DataTypes.FLOAT;
      }
    case 'Boolean':
      return DataTypes.BOOLEAN;
    case 'Date':
      if (sqlType === SQLDataType.TIME) {
        return DataTypes.TIME;
      } else if (sqlType === SQLDataType.DATETIME || sqlType === SQLDataType.TIMESTAMP) {
        return DataTypes.DATE;
      } else {
        return DataTypes.DATE;
      }
    case 'JSON':
      return DataTypes.JSON;
    case 'Vector':
      return DataTypes.JSON;
    case 'Relation':
    case 'ObjectId':
      return DataTypes.UUID;
  }

  return DataTypes.JSON;
}

function iterDeep(schema: any, resSchema: any, indexed: Set<string>) {
  for (const key of Object.keys(schema)) {
    if (isArray(schema[key])) {
      resSchema[key] = extractArrayType(schema[key], key, indexed);
    } else if (isObject(schema[key])) {
      resSchema[key] = extractObjectType(schema[key]);
      if (!resSchema[key].hasOwnProperty('type')) {
        iterDeep(schema[key], resSchema[key], indexed);
      }
    } else {
      resSchema[key] = extractType(schema[key]);
    }
  }
}

/** The items of these are kept as text and read as numbers. */
const NUMBER_TYPES = new Set<unknown>([
  DataTypes.FLOAT,
  DataTypes.DOUBLE,
  DataTypes.INTEGER,
]);

function extractArrayType(arrayField: UntypedArray, field: string, indexed: Set<string>) {
  let arrayElementType;
  if (arrayField[0] !== null && typeof arrayField[0] === 'object') {
    if (arrayField[0].hasOwnProperty('type')) {
      arrayElementType = extractType(arrayField[0].type);
    } else {
      arrayElementType = DataTypes.JSON;
    }
  } else {
    arrayElementType = extractType(arrayField[0]);
  }
  if (arrayElementType === DataTypes.JSON) {
    return { type: DataTypes.JSON };
  } else {
    return {
      // MySQL and MariaDB cannot index a text of any length
      type: indexed.has(field) ? DataTypes.STRING : DataTypes.TEXT,
      get(): any {
        // @ts-ignore
        const list: string | null | undefined = this.getDataValue(field);
        if (isNil(list)) return list;
        const items = decodeList(list);
        if (NUMBER_TYPES.has(arrayElementType)) return items.map(Number);
        if (arrayElementType === DataTypes.BOOLEAN) return items.map(i => i === 'true');
        return items;
      },
      set(val: any): any {
        // @ts-ignore
        this.setDataValue(field, isNil(val) ? val : encodeList(val));
      },
    };
  }
}

function extractObjectType(objectField: Indexable) {
  const res: {
    type: any;
    defaultValue?: any;
    primaryKey?: boolean;
    unique?: boolean;
    allowNull?: boolean;
  } = { type: null };

  if (objectField.hasOwnProperty('type')) {
    if (isObject(objectField.type) && !isArray(objectField.type)) {
      return objectField.type;
    }
    // a list declared like this is JSON
    res.type = extractType(objectField.type, objectField.sqlType);
    if (objectField.hasOwnProperty('default')) {
      res.defaultValue = checkDefaultValue(objectField.type, objectField.default);
    }
  } else {
    return objectField;
  }

  return extractFieldProperties(objectField, res);
}

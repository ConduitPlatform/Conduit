import {
  ConduitModel,
  ConduitReturn,
  Indexable,
  TYPE,
  UntypedArray,
} from '@conduitplatform/grpc-sdk';
import { ConduitParser, ParserUtils } from '../classes/index.js';
import { applyOpenApiFieldValidation } from './SimpleTypeParamUtils.js';

export interface ParseResult {
  type: string;
  format?: string;
  properties?: {};
  items?: {
    type: string;
    properties: {};
  };
}

export interface SwaggerDefinition {
  type?: 'object' | 'string' | 'array' | 'boolean' | 'number';
  $ref?: string;
}

export interface SwaggerString extends SwaggerDefinition {
  type: 'string';
  format?: 'date-time';
}

export interface SwaggerObject extends SwaggerDefinition {
  type: 'object';
  properties: { [key: string]: SwaggerDefinition };
  required?: []; // empty array is invalid: https://swagger.io/docs/specification/data-models/data-types/#required
}

export interface ProcessingObject {
  type: 'object' | 'string' | 'array' | 'boolean' | 'number' | undefined;
  format?: string;
  properties: Indexable;
  required?: (string | keyof ProcessingObject['properties'])[];
  items?: SwaggerDefinition | SwaggerObject | SwaggerString;
}

export class SwaggerParser extends ConduitParser<ParseResult, ProcessingObject> {
  extractTypes(
    name: string,
    fields: ConduitModel | ConduitReturn,
    isInput: boolean,
  ): ParseResult {
    if (!isInput) {
      if (name === fields)
        this.requestedTypes.add(name); // implicit fields (db schema)
      else this.knownTypes.add(name);
    }
    this.isInput = isInput;
    this.result = this.getInitializedResult();
    this.result = super.extractTypesInternal(name, fields) as ParseResult;
    return this.result;
  }

  protected getType(conduitType: TYPE) {
    const res: {
      type?: string;
      $ref?: string;
      format?: string;
      properties?: object;
      items?: { type?: string };
      minItems?: number;
      maxItems?: number;
    } = {};
    switch (conduitType) {
      case TYPE.JSON:
        res.type = 'object';
        res.properties = {};
        break;
      // convict formats of config schemas
      case 'Object' as TYPE:
        res.type = 'object';
        break;
      case 'Array' as TYPE:
        res.type = 'array';
        res.items = {};
        break;
      case TYPE.Date:
        res.type = 'string';
        res.format = 'date-time';
        break;
      case TYPE.ObjectId:
      case TYPE.Relation:
        res.type = 'string';
        break;
      case TYPE.Vector:
        res.type = 'array';
        res.items = { type: 'number' };
        break;
      case 'String':
      case 'Number':
      case 'Boolean':
        res.type = conduitType.toLowerCase();
        break;
      default:
        this.requestedTypes.add(conduitType);
        res.$ref = `#/components/schemas/${conduitType}`;
    }
    return res;
  }

  protected getInitializedResult() {
    return {
      type: '',
    };
  }

  protected getProcessingObject(name: string, isArray: boolean): ProcessingObject {
    return {
      type: 'object',
      properties: {},
    };
  }

  protected finalizeProcessingObject(object: ProcessingObject): ProcessingObject {
    return object;
  }

  protected getResultFromString(
    processingObject: ProcessingObject,
    name: string,
    value: any,
    isRequired: boolean = false,
    isArray: boolean,
    isWhole: boolean,
    description?: string,
    sourceField?: unknown,
  ): void {
    if (isWhole) {
      Object.keys(processingObject).forEach(field => {
        // @ts-ignore
        delete processingObject[field];
      });
      Object.assign(processingObject, this.getType(value));
      const v = (sourceField as { validate?: unknown })?.validate;
      applyOpenApiFieldValidation(
        processingObject as unknown as Record<string, unknown>,
        v as any,
      );
      ParserUtils.applyVectorOpenApiConstraints(
        processingObject as unknown as Record<string, unknown>,
        sourceField,
      );
    } else {
      if (!processingObject.properties) {
        processingObject.properties = {};
      }
      processingObject.properties[name] = this.getType(value);
      if (description) processingObject.properties[name].description = description;
      const v = (sourceField as { validate?: unknown })?.validate;
      applyOpenApiFieldValidation(
        processingObject.properties[name] as Record<string, unknown>,
        v as any,
      );
      ParserUtils.applyVectorOpenApiConstraints(
        processingObject.properties[name] as Record<string, unknown>,
        sourceField,
      );
    }
    this.addFieldToRequired(processingObject, name, isRequired);
  }

  protected getResultFromObject(
    processingObject: ProcessingObject,
    name: string,
    fieldName: string,
    value: any,
    isRequired: boolean = false,
    isArray: boolean,
    description?: string,
    _sourceField?: unknown,
  ): void {
    if (description && name === 'body') {
      processingObject.properties[fieldName] = {
        type: 'string',
        description,
      };
    } else {
      processingObject.properties[fieldName] = {
        type: 'object',
        properties: this.extractTypes(name, value, this.isInput).properties,
      };
    }
    this.addFieldToRequired(processingObject, fieldName, isRequired);
  }

  protected getResultFromArray(
    processingObject: ProcessingObject,
    resolverName: string,
    name: string,
    value: UntypedArray,
    isRequired: boolean = false,
    nestedType?: boolean,
    description?: string,
    sourceField?: unknown,
  ): void {
    if (!processingObject.properties) {
      processingObject.properties = {};
    }
    processingObject.properties[name] = {
      type: 'array',
      description,
      // @ts-ignore
      items: super.arrayHandler(resolverName, name, value).properties[name],
    };
    if ((sourceField as { nullable?: boolean })?.nullable) {
      processingObject.properties[name].nullable = true;
    }
    const v = (sourceField as { validate?: unknown })?.validate;
    applyOpenApiFieldValidation(
      processingObject.properties[name] as Record<string, unknown>,
      v as any,
    );
    this.addFieldToRequired(processingObject, name, isRequired);
  }

  protected getResultFromRelation(
    processingObject: ProcessingObject,
    resolverName: string,
    name: string,
    value: any,
    isRequired: boolean = false,
    isArray: boolean,
    sourceField?: unknown,
  ): void {
    if (this.isInput) {
      processingObject.properties[name] = {
        type: 'string',
      };
      const v = (sourceField as { validate?: unknown })?.validate;
      applyOpenApiFieldValidation(
        processingObject.properties[name] as Record<string, unknown>,
        v as any,
      );
    } else {
      this.requestedTypes.add(value);
      processingObject.properties[name] = {
        oneOf: [
          {
            $ref: `#/components/schemas/${value}`,
          },
          {
            type: 'string',
          },
        ],
      };
    }
    this.addFieldToRequired(processingObject, name, isRequired);
  }

  private addFieldToRequired(
    processingObject: ProcessingObject,
    name: string,
    isRequired: boolean,
  ) {
    if (isRequired) {
      if (!processingObject.required) {
        processingObject.required = [];
      }
      processingObject.required.push(name);
    }
  }
}

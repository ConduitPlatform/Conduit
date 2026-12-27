import {
  ConduitModel,
  ConduitReturn,
  Indexable,
  UntypedArray,
} from '@conduitplatform/grpc-sdk';
import { ConduitParser, TypeRegistry } from '../classes/index.js';

export interface ResolverDefinition {
  [key: string]: {
    [key: string]: (parent: any) => any;
  };
}

export interface ParseResult {
  /** `Type.field` of each relation */
  relationFields: string[];
  typeString: string;
  parentResolve: ResolverDefinition;
}

export interface ProcessingObject {
  finalString: string;
  typeString: string;
}

/** GraphQL has no types without fields: a single one fails the schema of all routes. */
export const isEmptyType = (typeString: string) => typeString.endsWith('{} \n');

export class GraphQlParser extends ConduitParser<ParseResult, ProcessingObject> {
  /** Database types that routes return as a whole, but that did not exist. */
  readonly missingTypes: Set<string> = new Set();

  override reset() {
    super.reset();
    this.missingTypes.clear();
  }

  constructName(parent: string, child: string) {
    const parentName = parent.slice(0, 1).toUpperCase() + parent.slice(1);
    return parentName + child.slice(0, 1).toUpperCase() + child.slice(1);
  }

  extractTypes(
    name: string,
    fields: ConduitModel | ConduitReturn,
    isInput: boolean,
  ): ParseResult {
    if (!isInput) this.knownTypes.add(name);
    this.isInput = isInput;
    this.result = this.getInitializedResult();
    this.result.typeString = super.extractTypesInternal(name, fields).finalString;
    return this.result;
  }

  protected getProcessingObject(name: string, isArray: boolean): ProcessingObject {
    return {
      finalString: '',
      typeString: isArray ? '' : ` ${this.isInput ? 'input' : 'type'} ${name} {`,
    };
  }

  protected finalizeProcessingObject(object: ProcessingObject): ProcessingObject {
    object.typeString += '} \n';
    object.finalString += object.typeString;
    return object;
  }

  protected getType(conduitType: string) {
    switch (conduitType) {
      case 'String':
        return conduitType;
      case 'Number':
        return 'Number';
      case 'Boolean':
        return conduitType;
      case 'Date':
        return conduitType;
      case 'ObjectId':
        return 'ID';
      case 'JSON':
      case 'Object': // convict format of config schemas
        return 'JSONObject';
      case 'Array': // convict format of config schemas, items may be anything
        return '[JSON]';
      case 'Vector':
        return '[Number]';
      default:
        this.requestedTypes.add(conduitType);
        return conduitType;
    }
  }

  protected getResultFromString(
    processingObject: ProcessingObject,
    name: string,
    value: string,
    isRequired: boolean,
    isArray: boolean,
    isWhole: boolean,
    description?: string,
    _sourceField?: unknown,
  ): void {
    if (isWhole) {
      const typeFields = TypeRegistry.getInstance().getType(value);
      if (typeFields) {
        processingObject.typeString = this.extractTypes(
          name,
          typeFields,
          false,
        ).typeString;
      } else {
        processingObject.typeString = '';
        this.missingTypes.add(value);
      }
    } else {
      processingObject.typeString +=
        (description ? `""" ${description} """ ` : '') +
        `${name}: ${isArray ? '[' : ''}` +
        this.getType(value) +
        `${isArray ? `${isRequired ? '!' : ''}]` : ''} `;
    }
  }

  protected getResultFromObject(
    processingObject: ProcessingObject,
    name: string,
    fieldName: string,
    value: ConduitModel | ConduitReturn,
    isRequired: boolean = false,
    isArray: boolean,
    description?: string,
    _sourceField?: unknown,
  ): void {
    // object of some kind
    const nestedName = this.constructName(name, fieldName);
    const nested = this.extractTypesInternal(nestedName, value);
    if (isEmptyType(nested.typeString)) return;
    this.constructResolver(name, fieldName);
    processingObject.typeString +=
      (description ? `""" ${description} """ ` : '') +
      fieldName +
      ': ' +
      `${isArray ? '[' : ''}` +
      nestedName +
      `${isArray ? `${isRequired ? '!' : ''}]` : ''} `;
    processingObject.finalString += ' ' + nested.finalString + ' ';
  }

  protected getResultFromArray(
    processingObject: ProcessingObject,
    resolverName: string,
    name: string,
    value: UntypedArray,
    isRequired: boolean = false,
    nestedType?: boolean,
    description?: string,
    _sourceField?: unknown,
  ): void {
    const arrayProcessing = super.arrayHandler(resolverName, name, value);
    // items that are objects without fields
    if (!arrayProcessing.typeString) return;
    if (nestedType) {
      processingObject.typeString +=
        `""" ${description} """ ` +
        arrayProcessing.typeString.slice(0, arrayProcessing.typeString.length - 1) +
        (isRequired ? '!' : '') +
        ' ';
    } else {
      processingObject.typeString += arrayProcessing.typeString;
    }
    processingObject.finalString += arrayProcessing.finalString;
  }

  protected getResultFromRelation(
    processingObject: ProcessingObject,
    resolverName: string,
    name: string,
    value: string,
    isRequired: boolean = false,
    isArray: boolean,
    _sourceField?: unknown,
  ): void {
    this.result.relationFields.push(`${resolverName}.${name}`);
    this.requestedTypes.add(value);
    this.constructResolver(resolverName, name, true);
    processingObject.typeString +=
      name +
      ': ' +
      `${isArray ? '[' : ''}` +
      (this.isInput ? 'ID' : value) +
      `${isArray ? ']' : ''}` +
      (isRequired ? '!' : '') +
      ' ';
  }

  protected getInitializedResult() {
    return {
      relationFields: [],
      typeString: '',
      parentResolve: {},
    };
  }

  protected constructResolver(parent: string, fieldName: string, isRelation?: boolean) {
    if (!this.result.parentResolve[parent]) {
      this.result.parentResolve[parent] = {};
    }
    if (this.result.parentResolve[parent][fieldName]) return;
    if (isRelation) {
      this.result.parentResolve[parent][fieldName] = (parentObj: Indexable) => {
        if (Array.isArray(parentObj[fieldName])) {
          if (typeof parentObj[fieldName][0] === 'string') {
            return parentObj[fieldName].map((_id: string) => ({ _id }));
          }
          return parentObj[fieldName];
        } else {
          if (typeof parentObj[fieldName] === 'string') {
            return { _id: parentObj[fieldName] };
          }
          return parentObj[fieldName];
        }
      };
    } else {
      this.result.parentResolve[parent][fieldName] = (parentObj: Indexable) => {
        return parentObj[fieldName];
      };
    }
  }
}

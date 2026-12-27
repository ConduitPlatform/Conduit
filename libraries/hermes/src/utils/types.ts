import { ConduitModel } from '@conduitplatform/grpc-sdk';
import { TypeRegistry } from '../classes/index.js';
import { SwaggerParser } from '../Rest/SwaggerParser.js';
import { GraphQlParser } from '../GraphQl/GraphQlParser.js';

/** Imports the database types that were requested, and returns those that do not exist. */
export function importDbTypes(
  parser: SwaggerParser | GraphQlParser,
  importedTypeHandler: (
    typeName: string,
    typeFields: ConduitModel,
    gqlRefresh?: boolean,
  ) => void,
): string[] {
  const missing: string[] = [];
  // also visits the types that the imported ones request
  for (const typeName of parser.requestedTypes) {
    if (parser.knownTypes.has(typeName)) continue;
    const typeFields = TypeRegistry.getInstance().getType(typeName);
    if (!typeFields) {
      missing.push(typeName);
      continue;
    }
    importedTypeHandler(typeName, typeFields, false);
    parser.knownTypes.delete(typeName);
  }
  return missing;
}

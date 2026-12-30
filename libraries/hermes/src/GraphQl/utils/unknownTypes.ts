import {
  DefinitionNode,
  DocumentNode,
  FieldDefinitionNode,
  InputObjectTypeDefinitionNode,
  Kind,
  ObjectTypeDefinitionNode,
  parse,
  TypeNode,
} from 'graphql';
import { Indexable } from '@conduitplatform/grpc-sdk';

const BUILT_IN_SCALARS = ['String', 'Int', 'Float', 'Boolean', 'ID'];
const OPERATIONS = ['Query', 'Mutation'];

function namedType(type: TypeNode): string {
  return type.kind === Kind.NAMED_TYPE ? type.name.value : namedType(type.type);
}

function definitionsByKind(document: DocumentNode) {
  const scalars = new Set(BUILT_IN_SCALARS);
  const objects = new Map<string, ObjectTypeDefinitionNode>();
  const inputs = new Map<string, InputObjectTypeDefinitionNode>();
  for (const definition of document.definitions) {
    if (definition.kind === Kind.SCALAR_TYPE_DEFINITION) {
      scalars.add(definition.name.value);
    } else if (definition.kind === Kind.OBJECT_TYPE_DEFINITION) {
      objects.set(definition.name.value, definition);
    } else if (definition.kind === Kind.INPUT_OBJECT_TYPE_DEFINITION) {
      inputs.set(definition.name.value, definition);
    }
  }
  return { scalars, objects, inputs };
}

function resolversInUse(
  resolvers: Indexable,
  scalars: Set<string>,
  objects: Map<string, ObjectTypeDefinitionNode>,
): Indexable {
  const used: Indexable = {};
  for (const [name, resolver] of Object.entries(resolvers)) {
    if (scalars.has(name)) {
      used[name] = resolver;
      continue;
    }
    const fields = objects.get(name)?.fields?.map(field => field.name.value);
    if (!fields) continue;
    used[name] = Object.fromEntries(
      Object.entries(resolver).filter(([field]) => fields.includes(field)),
    );
  }
  return used;
}

/**
 * Leaves out what needs a type that does not exist, since one such type would fail the
 * schema of all routes: relations to it, and operations that take or return it.
 */
export function withoutUnknownTypes(
  typeDefs: string,
  resolvers: Indexable,
): { typeDefs: string | DocumentNode; resolvers: Indexable; removed: string[] } {
  const document = parse(typeDefs, { noLocation: true });
  const { scalars, objects, inputs } = definitionsByKind(document);
  const defined = new Set([...scalars, ...objects.keys(), ...inputs.keys()]);
  const removed: string[] = [];
  // the unknown type that a removed type needed
  const causes = new Map<string, string>();
  const causeOf = (type: string) => causes.get(type) ?? type;
  const missing = (type: TypeNode, known: Map<string, unknown>) => {
    const name = namedType(type);
    return scalars.has(name) || known.has(name) ? undefined : name;
  };

  // removing a type can make another one unusable
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, definition] of objects) {
      if (OPERATIONS.includes(name)) continue;
      let cause: string | undefined;
      const fields = definition.fields!.filter(field => {
        const type = missing(field.type, objects);
        if (!type) return true;
        cause ??= causeOf(type);
        const isRelation = !defined.has(type) && resolvers[name]?.[field.name.value];
        if (!isRelation) return true;
        removed.push(`${name}.${field.name.value} (unknown type ${type})`);
        return false;
      });
      const usable =
        fields.length > 0 && !fields.some(field => missing(field.type, objects));
      if (!usable) {
        causes.set(name, cause!);
        objects.delete(name);
        changed = true;
      } else if (fields.length < definition.fields!.length) {
        objects.set(name, { ...definition, fields });
      }
    }
    for (const [name, definition] of inputs) {
      const type = definition.fields!.map(f => missing(f.type, inputs)).find(Boolean);
      if (!type) continue;
      causes.set(name, causeOf(type));
      inputs.delete(name);
      changed = true;
    }
  }

  for (const name of OPERATIONS) {
    const definition = objects.get(name);
    if (!definition) continue;
    const fields = definition.fields!.filter((field: FieldDefinitionNode) => {
      const type =
        missing(field.type, objects) ??
        field.arguments!.map(arg => missing(arg.type, inputs)).find(Boolean);
      if (type) removed.push(`${field.name.value} (unknown type ${causeOf(type)})`);
      return !type;
    });
    if (fields.length > 0) objects.set(name, { ...definition, fields });
    else objects.delete(name);
  }
  if (removed.length === 0) return { typeDefs, resolvers, removed };

  const definitions = document.definitions.flatMap((definition): DefinitionNode[] => {
    if (definition.kind === Kind.OBJECT_TYPE_DEFINITION) {
      return [objects.get(definition.name.value)].filter(found => !!found);
    }
    if (definition.kind === Kind.INPUT_OBJECT_TYPE_DEFINITION) {
      return inputs.has(definition.name.value) ? [definition] : [];
    }
    return [definition];
  });
  return {
    typeDefs: { ...document, definitions },
    resolvers: resolversInUse(resolvers, scalars, objects),
    removed,
  };
}

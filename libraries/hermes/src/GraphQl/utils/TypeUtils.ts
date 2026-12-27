import { FieldsByTypeName } from 'graphql-parse-resolve-info';

/**
 * The paths of the relations in a selection, as `populate` takes them. The first level of
 * an answer that is not a document itself holds the documents, e.g. `documents`.
 */
export function findPopulation(
  selection: FieldsByTypeName,
  relationFields: ReadonlySet<string>,
  isDocument: boolean,
): string[] | undefined {
  const paths = new Set<string>();
  const visit = (types: FieldsByTypeName, parent: string[], isWrapper: boolean) => {
    for (const [type, fields] of Object.entries(types)) {
      for (const { name, fieldsByTypeName } of Object.values(fields)) {
        if (Object.keys(fieldsByTypeName).length === 0) continue;
        const isRelation = relationFields.has(`${type}.${name}`);
        const path = isWrapper && !isRelation ? parent : [...parent, name];
        if (isRelation) paths.add(path.join('.'));
        visit(fieldsByTypeName, path, false);
      }
    }
  };
  visit(selection, [], !isDocument);
  return paths.size > 0 ? [...paths] : undefined;
}

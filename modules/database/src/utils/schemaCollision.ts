export interface SchemaRef {
  name: string;
  collectionName?: string;
  ownerModule?: string;
}

export interface SchemaCollision {
  reason: 'name' | 'collection';
  with: string;
}

export type CollectionNameResolver = (schema: {
  name: string;
  collectionName?: string;
}) => string;

// case-insensitive clash of the candidate's name or storage collection with a registered schema
export function findSchemaCollision(
  candidate: { name: string; collectionName?: string },
  registered: Iterable<SchemaRef>,
  getCollectionName: CollectionNameResolver,
): SchemaCollision | undefined {
  const candidateName = candidate.name.toLowerCase();
  const candidateCollection = getCollectionName(candidate).toLowerCase();
  for (const other of registered) {
    if (other.name.toLowerCase() === candidateName) {
      return { reason: 'name', with: other.name };
    }
    if (getCollectionName(other).toLowerCase() === candidateCollection) {
      return { reason: 'collection', with: other.name };
    }
  }
  return undefined;
}

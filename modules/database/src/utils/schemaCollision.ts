export interface SchemaRef {
  name: string;
  collectionName?: string;
  ownerModule?: string;
}

export interface SchemaCollision {
  reason: 'name' | 'collection';
  with: string;
}

type CollectionNameResolver = (schema: {
  name: string;
  collectionName?: string;
}) => string;

/**
 * Finds a registered schema whose name or storage collection clashes with the
 * candidate, ignoring letter case. A schema never collides with itself (same name
 * for the collection comparison), so the helper can also be used for updates.
 */
export function findSchemaCollision(
  candidate: { name: string; collectionName?: string },
  registered: Iterable<SchemaRef>,
  getCollectionName: CollectionNameResolver,
  options: { ignoreOwner?: (owner: string | undefined) => boolean } = {},
): SchemaCollision | undefined {
  const candidateName = candidate.name.toLowerCase();
  const candidateCollection = getCollectionName(candidate).toLowerCase();
  for (const other of registered) {
    if (options.ignoreOwner?.(other.ownerModule)) continue;
    if (other.name.toLowerCase() === candidateName) {
      return { reason: 'name', with: other.name };
    }
    if (getCollectionName(other).toLowerCase() === candidateCollection) {
      return { reason: 'collection', with: other.name };
    }
  }
  return undefined;
}

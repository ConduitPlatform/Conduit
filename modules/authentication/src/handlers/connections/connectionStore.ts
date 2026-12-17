import { ConduitGrpcSdk, DatabaseOperations } from '@conduitplatform/grpc-sdk';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';
import { ExternalIdentity, OAuthConnection } from '../../models/index.js';
import { DiscoveryDocument, isDiscoveryFresh, issuerBase } from './discovery.logic.js';
import { OidcClient } from './oidcClient.js';
import { connectionEntriesOf } from '../../utils/realm.logic.js';

const CACHE_TTL_MS = 30_000;
const cache = new Map<string, { connection: OAuthConnection; at: number }>();

/** Drops every cached connection (a connection write, here or on another replica). */
export function invalidateConnectionCache() {
  cache.clear();
}

/**
 * The connection with this slug, secret included, cached for a short time. The bus event
 * of connection writes clears the cache on every replica, the TTL bounds a missed event.
 */
export async function findConnectionBySlug(
  slug: string,
): Promise<OAuthConnection | null> {
  const hit = cache.get(slug);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.connection;
  const connection = await OAuthConnection.getInstance().findOne(
    { slug },
    { select: '+clientSecret' },
  );
  if (!connection) {
    cache.delete(slug);
    return null;
  }
  cache.set(slug, { connection, at: Date.now() });
  return connection;
}

/** Whether any connection is enabled: the login routes exist only then. */
export async function anyConnectionEnabled(): Promise<boolean> {
  try {
    return (await OAuthConnection.getInstance().countDocuments({ enabled: true })) > 0;
  } catch (e) {
    ConduitGrpcSdk.Logger.error(e as Error);
    return false;
  }
}

/**
 * The discovery document of a connection: the copy cached on it while fresh (one hour,
 * and only for the issuer it was fetched for), else a new fetch that is stored back.
 */
export async function discoveryFor(
  connection: OAuthConnection,
  oidc: OidcClient,
): Promise<DiscoveryDocument> {
  const cached = connection.discovery;
  if (
    cached &&
    issuerBase(cached.issuer) === issuerBase(connection.issuerUrl) &&
    isDiscoveryFresh(connection.discoveryFetchedAt)
  ) {
    return cached;
  }
  const fresh = await oidc.fetchDiscovery(connection.issuerUrl);
  const fetchedAt = new Date();
  connection.discovery = fresh;
  connection.discoveryFetchedAt = fetchedAt;
  await OAuthConnection.getInstance()
    .findByIdAndUpdate(connection._id, {
      discovery: fresh,
      discoveryFetchedAt: fetchedAt,
    })
    .catch(e => ConduitGrpcSdk.Logger.error(e as Error));
  return fresh;
}

/** Throws when a realm lists a connection id that does not exist. */
export async function assertConnectionsExist(ids: string[]): Promise<void> {
  const unique = [...new Set(ids.map(String))];
  if (unique.length === 0) return;
  const found = await OAuthConnection.getInstance().findMany(
    { _id: { $in: unique } },
    { select: '_id' },
  );
  const known = new Set(found.map(connection => String(connection._id)));
  const missing = unique.filter(id => !known.has(id));
  if (missing.length > 0) {
    throw new ModuleError({
      ...errors.REALM_SETTINGS_INVALID,
      message: `strategies.connections: unknown connection ${missing.join(', ')}`,
    });
  }
}

/** The connection ids of a realm write that need to exist. */
export function connectionIdsOf(strategies: { connections?: unknown } | undefined) {
  return connectionEntriesOf(strategies?.connections).map(entry => entry.connection);
}

/** Removes the external identities of deleted users (pass `db` inside their transaction). */
export async function deleteUserExternalIdentities(
  userIds: string | string[],
  db?: DatabaseOperations,
): Promise<void> {
  const ids = (Array.isArray(userIds) ? userIds : [userIds]).map(String);
  if (ids.length === 0) return;
  await ExternalIdentity.getInstance().deleteMany(
    ids.length === 1 ? { user: ids[0] } : { user: { $in: ids } },
    db && { transaction: db },
  );
}

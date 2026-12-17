import { OAuthConsent, OAuthGrant } from '../models/index.js';
import { countUpdated } from './teamRealm.logic.js';

/**
 * Revocation cascades of the OAuth server: every function revokes the matching live
 * grants (their refresh tokens stop working and their access tokens fail at userinfo)
 * and returns how many were revoked. Logout does not call any of them.
 */
async function revoke(query: Record<string, unknown>): Promise<number> {
  const result = await OAuthGrant.getInstance().updateMany(
    { ...query, revokedAt: null },
    { revokedAt: new Date() },
  );
  return countUpdated(result);
}

const asIds = (ids: string | string[]) => (Array.isArray(ids) ? ids : [ids]).map(String);

function userQuery(ids: string | string[]) {
  const list = asIds(ids);
  return list.length === 1 ? { user: list[0] } : { user: { $in: list } };
}

/** User deleted, blocked or changed password. */
export function revokeUserGrants(userIds: string | string[]) {
  if (asIds(userIds).length === 0) return Promise.resolve(0);
  return revoke(userQuery(userIds));
}

/** User deleted: grants and stored consents go. */
export async function deleteUserOAuthData(userIds: string | string[]) {
  if (asIds(userIds).length === 0) return;
  await revoke(userQuery(userIds));
  await OAuthConsent.getInstance().deleteMany(userQuery(userIds));
}

/** Client disabled. */
export function revokeClientGrants(clientId: string) {
  return revoke({ client: String(clientId) });
}

/** Client deleted: grants are revoked and the consents of the client dropped. */
export async function deleteClientOAuthData(clientId: string) {
  const count = await revokeClientGrants(clientId);
  await OAuthConsent.getInstance().deleteMany({ client: String(clientId) });
  return count;
}

/** Realm OAuth server disabled, realm demoted or deleted. */
export function revokeRealmGrants(realmId: string) {
  return revoke({ realm: String(realmId) });
}

/** The user lost its membership of the realm. */
export function revokeUserRealmGrants(userId: string, realmId: string) {
  return revoke({ user: String(userId), realm: String(realmId) });
}

/** The user moved into a home realm: its global-issuer grants end (N2). */
export function revokeUserGlobalGrants(userIds: string | string[]) {
  if (asIds(userIds).length === 0) return Promise.resolve(0);
  return revoke({ ...userQuery(userIds), realm: null });
}

/** Global OAuth server disabled. */
export function revokeGlobalGrants() {
  return revoke({ realm: null });
}

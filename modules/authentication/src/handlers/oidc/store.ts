import { getConduitCode } from '@conduitplatform/grpc-sdk';
import {
  OAuthAuthorizationCode,
  OAuthAuthorizationRequest,
  OAuthConsent,
  OAuthGrant,
  OAuthRefreshTokenHistory,
} from '../../models/index.js';
import { mergeScopes } from './consent.logic.js';

const CLEANUP_INTERVAL_MS = 60_000;
let lastCleanup = 0;

const USED_CODE_RETENTION_MS = 24 * 3600_000;

/**
 * Drops expired requests, unused expired codes, used codes after a retention period (so late
 * replays still find them and revoke), and the history of expired grants. At most once a
 * minute per process, never throws.
 */
export async function cleanupExpired(now = Date.now()): Promise<void> {
  if (now - lastCleanup < CLEANUP_INTERVAL_MS) return;
  lastCleanup = now;
  const expired = { expiresAt: { $lt: new Date(now) } };
  await Promise.all([
    OAuthAuthorizationRequest.getInstance().deleteMany(expired),
    OAuthAuthorizationCode.getInstance().deleteMany({ ...expired, usedAt: null }),
    OAuthAuthorizationCode.getInstance().deleteMany({
      usedAt: { $lt: new Date(now - USED_CODE_RETENTION_MS) },
    }),
    OAuthRefreshTokenHistory.getInstance().deleteMany(expired),
  ]).catch(() => undefined);
}

/** Test hook: lets the next insert run the cleanup again. */
export function resetCleanupThrottle() {
  lastCleanup = 0;
}

function isNoMatch(error: unknown): boolean {
  return (
    getConduitCode(error) === 'DOCUMENT_NOT_FOUND' ||
    (error as { code?: number } | null)?.code === 5
  );
}

/**
 * A conditional single-document update: the database applies the filter and the patch in
 * one step (Mongo findOneAndUpdate, SQL row lock), so of two concurrent callers exactly one
 * gets the document back. Null when nothing matched.
 */
export async function claimOne<M extends { updateOne(...args: any[]): Promise<any> }>(
  model: M,
  filter: Record<string, unknown>,
  patch: Record<string, unknown>,
): Promise<Awaited<ReturnType<M['updateOne']>> | null> {
  try {
    return (await model.updateOne(filter, patch)) ?? null;
  } catch (e) {
    if (isNoMatch(e)) return null;
    throw e;
  }
}

export async function createAuthorizationRequest(
  fields: Parameters<OAuthAuthorizationRequest['create']>[0],
) {
  await cleanupExpired();
  return OAuthAuthorizationRequest.getInstance().create(fields);
}

export function findAuthorizationRequest(requestId: string) {
  return OAuthAuthorizationRequest.getInstance().findOne(
    { requestId },
    { readPreference: 'primary' },
  );
}

/** pending -> completed, once (a second `complete` of the same request gets null). */
export function claimRequestCompletion(
  requestId: string,
  patch: Record<string, unknown>,
  now = new Date(),
) {
  return claimOne(
    OAuthAuthorizationRequest.getInstance(),
    { requestId, status: 'pending', expiresAt: { $gt: now } },
    { ...patch, status: 'completed' },
  );
}

/** completed -> consumed, once (the resume hop). */
export function claimRequestConsumption(requestId: string, now = new Date()) {
  return claimOne(
    OAuthAuthorizationRequest.getInstance(),
    { requestId, status: 'completed', expiresAt: { $gt: now } },
    { status: 'consumed' },
  );
}

export async function createAuthorizationCode(
  fields: Parameters<OAuthAuthorizationCode['create']>[0],
) {
  await cleanupExpired();
  return OAuthAuthorizationCode.getInstance().create(fields);
}

export function findAuthorizationCode(codeHash: string) {
  return OAuthAuthorizationCode.getInstance().findOne(
    { codeHash },
    { readPreference: 'primary' },
  );
}

export type CodeClaim =
  | { status: 'claimed'; code: OAuthAuthorizationCode }
  | { status: 'reused'; code: OAuthAuthorizationCode }
  | { status: 'expired' };

/**
 * Single-use claim of a code that already passed validation. A code that was claimed
 * before is marked as reused.
 */
export async function claimAuthorizationCode(
  codeHash: string,
  now = new Date(),
): Promise<CodeClaim> {
  const model = OAuthAuthorizationCode.getInstance();
  const claimed = await claimOne(
    model,
    { codeHash, usedAt: null, expiresAt: { $gt: now } },
    { usedAt: now },
  );
  if (claimed) return { status: 'claimed', code: claimed as OAuthAuthorizationCode };
  const existing = await findAuthorizationCode(codeHash);
  if (!existing || !existing.usedAt) return { status: 'expired' };
  await model.updateOne({ _id: existing._id }, { reusedAt: now }).catch(() => undefined);
  return { status: 'reused', code: existing };
}

export async function recordConsent(user: string, client: string, scopes: string[]) {
  const model = OAuthConsent.getInstance();
  const existing = await model.findOne({ user, client });
  const now = new Date();
  if (existing) {
    await model.findByIdAndUpdate(existing._id, {
      scopes: mergeScopes(existing.scopes, scopes),
      grantedAt: now,
    });
    return;
  }
  try {
    await model.create({ user, client, scopes, grantedAt: now });
  } catch {
    // lost the race against the unique (user, client) index: the other write stands
  }
}

export async function findConsentScopes(user: string, client: string) {
  const consent = await OAuthConsent.getInstance().findOne({ user, client });
  return consent ? consent.scopes : null;
}

export function findGrantById(id: string) {
  return OAuthGrant.getInstance().findOne({ _id: id }, { readPreference: 'primary' });
}

import { createHash } from 'node:crypto';
import type { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';

export const MAX_FAILED_ATTEMPTS = 5;
export const MAX_ADMIN_TOTP_ATTEMPTS = 20;
const FAILURE_WINDOW_SECONDS = 15 * 60;
const TOTP_STEP_SECONDS = 30;
const TOTP_REPLAY_TTL_SECONDS = 120;

export type ThrottleStore = {
  /** Increments the counter, starting its expiry window when it has none. Resolves to the new count. */
  incrWithExpiry(key: string, ttlSeconds: number): Promise<number>;
  /** Stores `value` only when the key is missing or holds a smaller number. Resolves to whether it was stored. */
  setIfGreater(key: string, value: number, ttlSeconds: number): Promise<boolean>;
  del(key: string): Promise<unknown>;
};

function digestKey(prefix: string, subject: string, clientIp?: string) {
  const input = clientIp ? `${subject}\n${clientIp}` : subject;
  return `${prefix}${createHash('sha256').update(input).digest('hex')}`;
}

function knownClientIp(clientIp?: string) {
  return clientIp && clientIp !== 'unknown' ? clientIp : undefined;
}

export function loginFailureKey(username: string, clientIp?: string) {
  return digestKey('admin:login:fail:', username, knownClientIp(clientIp));
}

export function twoFaFailureKey(adminId: string, clientIp?: string) {
  const ip = knownClientIp(clientIp);
  return ip ? digestKey('admin:2fa:fail:', adminId, ip) : `admin:2fa:fail:${adminId}`;
}

export function twoFaAdminFailureKey(adminId: string) {
  return `admin:2fa:fail:admin:${adminId}`;
}

/** Counts an attempt before the credential is checked and rejects once the limit is exceeded. */
export async function registerAttempt(store: ThrottleStore, key: string) {
  const count = await store.incrWithExpiry(key, FAILURE_WINDOW_SECONDS);
  if (count > MAX_FAILED_ATTEMPTS) {
    throw new ModuleError(errors.ADMIN_LOGIN_THROTTLED);
  }
}

/**
 * Applies the attempt limits and one-time-use rule to a TOTP verification result
 * (`null` when the code did not verify, otherwise the matched step offset).
 */
export async function consumeTotp(
  store: ThrottleStore,
  adminId: string,
  verification: { delta: number } | null | undefined,
  nowMs: number = Date.now(),
  clientIp?: string,
) {
  const failKey = twoFaFailureKey(adminId, clientIp);
  const adminKey = twoFaAdminFailureKey(adminId);
  const [ipCount, adminCount] = await Promise.all([
    store.incrWithExpiry(failKey, FAILURE_WINDOW_SECONDS),
    store.incrWithExpiry(adminKey, FAILURE_WINDOW_SECONDS),
  ]);
  if (ipCount > MAX_FAILED_ATTEMPTS || adminCount > MAX_ADMIN_TOTP_ATTEMPTS) {
    throw new ModuleError(errors.ADMIN_LOGIN_THROTTLED);
  }
  const accepted =
    !!verification &&
    (await store.setIfGreater(
      `admin:totp:last:${adminId}`,
      Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS) + verification.delta,
      TOTP_REPLAY_TTL_SECONDS,
    ));
  if (!accepted) {
    throw new ModuleError(errors.ADMIN_TWO_FA_CODE_INVALID);
  }
  await store.del(failKey);
  await store.del(adminKey);
}

const INCR_WITH_EXPIRY_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 or redis.call('TTL', KEYS[1]) < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return count
`;

const SET_IF_GREATER_SCRIPT = `
local last = redis.call('GET', KEYS[1])
if last and tonumber(ARGV[1]) <= tonumber(last) then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return 1
`;

let throttleStore: ThrottleStore | undefined;

export function getThrottleStore(grpcSdk: ConduitGrpcSdk) {
  if (!throttleStore) {
    const client = grpcSdk.redisManager.getClient({ keyPrefix: 'admin_throttle_' });
    throttleStore = {
      incrWithExpiry: async (key, ttlSeconds) =>
        Number(await client.eval(INCR_WITH_EXPIRY_SCRIPT, 1, key, ttlSeconds)),
      setIfGreater: async (key, value, ttlSeconds) =>
        (await client.eval(SET_IF_GREATER_SCRIPT, 1, key, value, ttlSeconds)) === 1,
      del: key => client.del(key),
    };
  }
  return throttleStore;
}

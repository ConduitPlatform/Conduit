import { createHash, timingSafeEqual } from 'node:crypto';

function digest(value: string) {
  return createHash('sha256').update(value).digest();
}

/** Compares the masterkey header to the configured key in constant time. */
export function isValidMasterKey(
  header: unknown,
  masterKey: string | undefined,
): boolean {
  if (!masterKey?.trim() || typeof header !== 'string') return false;
  return timingSafeEqual(digest(header), digest(masterKey));
}

export function assertMasterKeyConfigured(env: NodeJS.ProcessEnv = process.env) {
  if (!env.MASTER_KEY?.trim()) {
    throw new Error('MASTER_KEY must be set. Generate one with: openssl rand -hex 32');
  }
}

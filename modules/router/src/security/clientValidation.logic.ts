import { createHash, timingSafeEqual } from 'node:crypto';

export function sha256Hex(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export function normalizeClientId(clientId: unknown) {
  if (typeof clientId !== 'string') return undefined;
  return clientId.length > 0 && clientId.length <= 128 ? clientId : undefined;
}

export function clientCacheKey(clientId: string) {
  return `router:client:${sha256Hex(clientId)}`;
}

export function secretMatchesDigest(presented: unknown, storedDigest: string) {
  if (typeof presented !== 'string') return false;
  const a = Buffer.from(sha256Hex(presented), 'hex');
  const b = Buffer.from(storedDigest, 'hex');
  return a.length === b.length && timingSafeEqual(new Uint8Array(a), new Uint8Array(b));
}

/**
 * Matches an origin or hostname against a `*.domain` pattern: the domain itself or
 * any subdomain of it, with or without a scheme. Whatever precedes `*.` in the
 * configured value is ignored.
 */
export function wildcardMatches(configuredDomain: string, origin: string) {
  const base = configuredDomain.split('*.')[1];
  if (!base) return false;
  return origin === base || origin.endsWith(`.${base}`) || origin.endsWith(`://${base}`);
}

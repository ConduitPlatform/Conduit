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
  return a.length === b.length && timingSafeEqual(a, b);
}

function extractHostname(origin: string) {
  const value = origin.trim();
  if (!value) return undefined;
  try {
    return new URL(
      value.includes('://') ? value : `http://${value}`,
    ).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Matches an origin against a configured domain: exact hostname or `*.domain` wildcard. */
export function domainMatches(configuredDomain: string, origin: string) {
  if (configuredDomain === '*') return true;
  const host = extractHostname(origin);
  if (!host) return false;
  if (!configuredDomain.includes('*')) return host === extractHostname(configuredDomain);
  if (!configuredDomain.startsWith('*.')) return false;
  const base = extractHostname(configuredDomain.slice(2));
  return !!base && (host === base || host.endsWith(`.${base}`));
}

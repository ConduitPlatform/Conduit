import { BlockList, isIP } from 'node:net';
import type { IncomingHttpHeaders } from 'node:http';
import { CLOUDFLARE_CIDRS } from './cloudflareRanges.js';

function normalizeHeader(
  headers: IncomingHttpHeaders | Record<string, unknown>,
  key: string,
): string | undefined {
  const v = (headers as IncomingHttpHeaders)[key];
  if (v == null) return undefined;
  const s = Array.isArray(v) ? v[0] : v;
  if (s == null || s === '') return undefined;
  return typeof s === 'string' ? s : String(s);
}

function joinedHeader(
  headers: IncomingHttpHeaders | Record<string, unknown>,
  key: string,
): string | undefined {
  const v = (headers as IncomingHttpHeaders)[key];
  if (v == null) return undefined;
  const s = Array.isArray(v) ? v.join(',') : String(v);
  return s === '' ? undefined : s;
}

const OPT_IN_HEADERS = ['cf-connecting-ip', 'x-real-ip', 'x-original-forwarded-for'];

const DEFAULT_TRUSTED_CIDRS = [
  '127.0.0.0/8',
  '::1/128',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '100.64.0.0/10',
  '169.254.0.0/16',
  'fe80::/10',
  'fc00::/7',
];

const MAPPED_DOTTED = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i;
const MAPPED_HEX = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i;

/** Canonical IP string (IPv4-mapped IPv6 becomes IPv4), or undefined. */
function parseIp(value: string | undefined): string | undefined {
  if (!value) return undefined;
  let v = value.trim();
  if (!v) return undefined;
  if (v.startsWith('[')) {
    const end = v.indexOf(']');
    if (end === -1) return undefined;
    v = v.slice(1, end);
  } else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(v)) {
    v = v.slice(0, v.lastIndexOf(':'));
  }
  const zone = v.indexOf('%');
  if (zone !== -1) v = v.slice(0, zone);
  const family = isIP(v);
  if (!family) return undefined;
  if (family === 6) {
    const dotted = MAPPED_DOTTED.exec(v);
    if (dotted && isIP(dotted[1]) === 4) return dotted[1];
    const hex = MAPPED_HEX.exec(v);
    if (hex) {
      const hi = parseInt(hex[1], 16);
      const lo = parseInt(hex[2], 16);
      return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    }
  }
  return v;
}

function addCidr(list: BlockList, entry: string): boolean {
  const slash = entry.indexOf('/');
  const addrPart = slash === -1 ? entry : entry.slice(0, slash);
  const addr = parseIp(addrPart);
  if (!addr) return false;
  const family = isIP(addr);
  const max = family === 4 ? 32 : 128;
  let prefix = max;
  if (slash !== -1) {
    const p = entry.slice(slash + 1);
    if (!/^\d{1,3}$/.test(p)) return false;
    prefix = Number(p);
    if (prefix > max) return false;
    // a mapped IPv6 prefix refers to the embedded IPv4 range
    if (family === 4 && isIP(addrPart.trim()) === 6) {
      if (prefix < 96) return false;
      prefix -= 96;
    }
  }
  list.addSubnet(addr, prefix, family === 4 ? 'ipv4' : 'ipv6');
  return true;
}

function buildList(cidrs: readonly string[]): { list: BlockList; invalid: string[] } {
  const list = new BlockList();
  const invalid: string[] = [];
  for (const c of cidrs) {
    if (!addCidr(list, c.trim())) invalid.push(c);
  }
  return { list, invalid };
}

function isInList(list: BlockList, ip: string): boolean {
  return list.check(ip, isIP(ip) === 4 ? 'ipv4' : 'ipv6');
}

let cloudflareList: BlockList | undefined;
function cloudflare(): BlockList {
  return (cloudflareList ??= buildList(CLOUDFLARE_CIDRS).list);
}

function cloudflareTrusted(): boolean {
  return process.env.TRUSTED_PROXY_CLOUDFLARE?.trim().toLowerCase() !== 'false';
}

let warnedUntrustedForwarding = false;
function warnUntrustedForwarding() {
  if (warnedUntrustedForwarding) return;
  warnedUntrustedForwarding = true;
  console.warn(
    'Ignoring X-Forwarded-For from a peer that is not a trusted proxy. ' +
      'If requests arrive through a reverse proxy or load balancer, add its address range to TRUSTED_PROXY_CIDRS.',
  );
}

const matcherCache = new Map<string, BlockList>();

function trustedMatcher(): BlockList {
  const defaults = process.env.TRUSTED_PROXY_DEFAULTS?.trim().toLowerCase() !== 'false';
  const withCloudflare = cloudflareTrusted();
  const extra = process.env.TRUSTED_PROXY_CIDRS ?? '';
  const key = `${defaults ? 1 : 0}|${withCloudflare ? 1 : 0}|${extra}`;
  const cached = matcherCache.get(key);
  if (cached) return cached;
  const entries = extra
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const { list, invalid } = buildList([
    ...(defaults
      ? [...DEFAULT_TRUSTED_CIDRS, ...(withCloudflare ? CLOUDFLARE_CIDRS : [])]
      : []),
    ...entries,
  ]);
  if (invalid.length > 0) {
    console.warn(
      `TRUSTED_PROXY_CIDRS: ignoring ${invalid.length} entr${invalid.length === 1 ? 'y' : 'ies'} that are not valid IP addresses or CIDR ranges`,
    );
  }
  matcherCache.set(key, list);
  return list;
}

function explicitHops(): number | undefined {
  const env = process.env.TRUSTED_PROXY_HOPS;
  if (env == null || env.trim() === '') return undefined;
  const hops = Number(env);
  return Number.isInteger(hops) && hops >= 0 ? hops : 1;
}

function trustedHeaderValue(
  headers: IncomingHttpHeaders | Record<string, unknown>,
): string | undefined {
  const name = process.env.TRUSTED_IP_HEADER?.trim().toLowerCase();
  if (!name || !OPT_IN_HEADERS.includes(name)) return undefined;
  const v = normalizeHeader(headers, name);
  const first = name === 'x-original-forwarded-for' ? v?.split(',')[0] : v;
  return parseIp(first);
}

/**
 * Resolves the client IP used for rate limiting. Forwarded headers are only honoured when the
 * socket peer is a trusted proxy (private ranges, Cloudflare, `TRUSTED_PROXY_CIDRS`);
 * `TRUSTED_PROXY_HOPS` instead selects the n-th `x-forwarded-for` entry from the right.
 */
export function extractClientIp(
  headers: IncomingHttpHeaders | Record<string, unknown>,
  fallbackIp?: string,
): string {
  const peer = parseIp(fallbackIp);
  const hops = explicitHops();

  if (hops !== undefined) {
    const fallback = peer ?? 'unknown';
    if (hops === 0) return fallback;
    const fromHeader = trustedHeaderValue(headers);
    if (fromHeader) return fromHeader;
    const xff = normalizeHeader(headers, 'x-forwarded-for');
    if (xff) {
      const parts = xff.split(',');
      const ip = parseIp(parts[parts.length - hops]);
      if (ip) return ip;
    }
    return fallback;
  }

  if (!peer) return 'unknown';
  const trusted = trustedMatcher();
  const raw = joinedHeader(headers, 'x-forwarded-for');
  if (!isInList(trusted, peer)) {
    if (raw) warnUntrustedForwarding();
    return peer;
  }

  const fromHeader = trustedHeaderValue(headers);
  if (fromHeader) return fromHeader;

  const cf = cloudflareTrusted() ? cloudflare() : undefined;
  // A Cloudflare hop ends the chain: the client is the address it reports, else the hop itself.
  const atCloudflare = (ip: string): string | undefined => {
    if (!cf || !isInList(cf, ip)) return undefined;
    return parseIp(normalizeHeader(headers, 'cf-connecting-ip')) ?? ip;
  };

  const peerAtCloudflare = atCloudflare(peer);
  if (peerAtCloudflare) return peerAtCloudflare;

  const entries = raw
    ? raw
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
    : [];
  let last = peer;
  for (let i = entries.length - 1; i >= 0; i--) {
    const ip = parseIp(entries[i]);
    if (!ip) return last;
    if (!isInList(trusted, ip)) return ip;
    const atCf = atCloudflare(ip);
    if (atCf) return atCf;
    last = ip;
  }
  return last;
}

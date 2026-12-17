import { isIP } from 'net';

/*
 * SSRF guards for the requests a connection makes to its issuer (discovery, JWKS, token
 * endpoint, userinfo). Pure: address and URL checks only. The lookup and the pinned
 * connection are in ./guardedFetch.ts.
 */

/**
 * The development override: with CONDUIT_OAUTH_ALLOW_PRIVATE_HOSTS=true, connections may
 * use plain http and reach private, loopback and link-local addresses (two Conduits in a
 * docker network, localhost). It is an explicit opt-in, never implied by NODE_ENV.
 */
export function privateHostsAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CONDUIT_OAUTH_ALLOW_PRIVATE_HOSTS === 'true';
}

function ipv4ToNumber(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

// [network, prefix length]
const BLOCKED_IPV4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
];

export function isBlockedIPv4(ip: string): boolean {
  const value = ipv4ToNumber(ip);
  if (value === null) return true;
  return BLOCKED_IPV4.some(([network, bits]) => {
    const base = ipv4ToNumber(network)!;
    const size = 2 ** (32 - bits);
    return Math.floor(value / size) === Math.floor(base / size);
  });
}

/** The eight 16-bit groups of an IPv6 address, or null when it is malformed. */
export function expandIPv6(ip: string): number[] | null {
  let address = ip.split('%')[0].toLowerCase();
  const lastColon = address.lastIndexOf(':');
  if (address.includes('.')) {
    const v4 = ipv4ToNumber(address.slice(lastColon + 1));
    if (v4 === null) return null;
    const high = Math.floor(v4 / 65536).toString(16);
    const low = (v4 % 65536).toString(16);
    address = `${address.slice(0, lastColon + 1)}${high}:${low}`;
  }
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] === '' ? [] : halves[0].split(':');
  const tail = halves.length === 2 && halves[1] !== '' ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [
    ...head,
    ...Array(halves.length === 2 ? missing : 0).fill('0'),
    ...tail,
  ];
  const numbers = groups.map(group =>
    /^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN,
  );
  return numbers.length === 8 && numbers.every(n => !Number.isNaN(n)) ? numbers : null;
}

export function isBlockedIPv6(ip: string): boolean {
  const groups = expandIPv6(ip);
  if (!groups) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const embeddedV4 = `${g6 >> 8}.${g6 & 255}.${g7 >> 8}.${g7 & 255}`;
  const zeroPrefix = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
  // :: and ::1
  if (zeroPrefix && g4 === 0 && g5 === 0 && g6 === 0 && g7 <= 1) return true;
  // IPv4-mapped ::ffff:a.b.c.d and the deprecated IPv4-compatible ::a.b.c.d
  if (zeroPrefix && g4 === 0 && (g5 === 0xffff || g5 === 0)) {
    return isBlockedIPv4(embeddedV4);
  }
  // IPv4-translated ::ffff:0:a.b.c.d (SIIT)
  if (zeroPrefix && g4 === 0xffff && g5 === 0) return isBlockedIPv4(embeddedV4);
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return true; // local-use NAT64 64:ff9b:1::/48
  if (g0 === 0x100 && g1 === 0 && g2 === 0 && g3 === 0) return true; // discard 100::/64
  // NAT64 64:ff9b::/96 embeds an IPv4 address
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return isBlockedIPv4(embeddedV4);
  }
  if ((g0 & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((g0 & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g0 & 0xffc0) === 0xfec0) return true; // deprecated site-local fec0::/10
  if ((g0 & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // documentation
  if (g0 === 0x2001 && g1 === 0) return true; // Teredo 2001::/32
  if (g0 === 0x2001 && g1 === 2 && g2 === 0) return true; // benchmarking 2001:2::/48
  if (g0 === 0x2001 && g1 >= 0x10 && g1 <= 0x2f) return true; // ORCHID 2001:10::/28, 2001:20::/28
  if (g0 === 0x3fff && (g1 & 0xf000) === 0) return true; // documentation 3fff::/20
  if (g0 === 0x2002)
    return isBlockedIPv4(`${g1 >> 8}.${g1 & 255}.${g2 >> 8}.${g2 & 255}`); // 6to4
  // only global unicast 2000::/3 is reachable
  return (g0 & 0xe000) !== 0x2000;
}

/** Whether an address must never be reached by an issuer request. Malformed = blocked. */
export function isBlockedAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return isBlockedIPv4(ip);
  if (family === 6) return isBlockedIPv6(ip);
  return true;
}

export class OutboundUrlError extends Error {}

/**
 * Checks the URL of an issuer request and returns it parsed. https only; with the
 * development override also http. No credentials in the URL, no fragment.
 */
export function validateOutboundUrl(
  value: string,
  options: { allowPrivateHosts: boolean },
): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new OutboundUrlError('not a valid URL');
  }
  if (
    url.protocol !== 'https:' &&
    !(options.allowPrivateHosts && url.protocol === 'http:')
  ) {
    throw new OutboundUrlError('only https URLs are allowed');
  }
  if (url.username !== '' || url.password !== '') {
    throw new OutboundUrlError('URLs with credentials are not allowed');
  }
  if (url.hash !== '') throw new OutboundUrlError('URLs with a fragment are not allowed');
  if (url.hostname === '') throw new OutboundUrlError('the URL has no host');
  return url;
}

/**
 * Picks the address to connect to from a DNS answer: every address must be allowed
 * (one blocked answer rejects the host), the first one is used.
 */
export function pickAllowedAddress(
  addresses: ReadonlyArray<{ address: string; family: number }>,
  options: { allowPrivateHosts: boolean },
): { address: string; family: number } {
  if (addresses.length === 0) throw new OutboundUrlError('the host did not resolve');
  if (!options.allowPrivateHosts) {
    const blocked = addresses.find(entry => isBlockedAddress(entry.address));
    if (blocked) {
      throw new OutboundUrlError('the host resolves to a non-public address');
    }
  }
  return addresses[0];
}

/** Hostname as `net` reports it: IPv6 literals come without brackets. */
export function hostnameOf(url: URL): string {
  return url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
}

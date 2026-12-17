import http, { IncomingHttpHeaders } from 'http';
import https from 'https';
import { lookup } from 'dns/promises';
import { isIP } from 'net';
import {
  hostnameOf,
  OutboundUrlError,
  pickAllowedAddress,
  privateHostsAllowed,
  validateOutboundUrl,
} from './ssrf.logic.js';

export const REQUEST_TIMEOUT_MS = 5000;
export const MAX_RESPONSE_BYTES = 256 * 1024;

export type GuardedRequest = {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
};

export type GuardedResponse = {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
};

/** What the connection code needs from the network; tests replace it. */
export type OutboundHttp = (
  url: string,
  request?: GuardedRequest,
) => Promise<GuardedResponse>;

type Resolver = (
  host: string,
) => Promise<ReadonlyArray<{ address: string; family: number }>>;

export type GuardedOptions = {
  allowPrivateHosts?: boolean;
  resolve?: Resolver;
  timeoutMs?: number;
  maxBytes?: number;
};

/**
 * One request to an issuer endpoint. The host is resolved here, every answer must be a
 * public address (unless the development override is on), and the connection is pinned
 * to the checked address so a second lookup cannot rebind it. Redirects are not followed
 * (the caller sees the 3xx), the body is capped and the whole exchange has a deadline.
 */
export async function guardedRequest(
  url: string,
  request: GuardedRequest = {},
  options: GuardedOptions = {},
): Promise<GuardedResponse> {
  const allowPrivateHosts = options.allowPrivateHosts ?? privateHostsAllowed();
  const target = validateOutboundUrl(url, { allowPrivateHosts });
  const host = hostnameOf(target);
  const resolve: Resolver = options.resolve ?? (name => lookup(name, { all: true }));
  const family = isIP(host);
  const answers = family === 0 ? await resolve(host) : [{ address: host, family }];
  const { address, family: addressFamily } = pickAllowedAddress(answers, {
    allowPrivateHosts,
  });

  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;
  const transport = target.protocol === 'https:' ? https : http;

  return new Promise<GuardedResponse>((resolvePromise, reject) => {
    const req = transport.request(
      target,
      {
        method: request.method ?? 'GET',
        headers: {
          Accept: 'application/json',
          ...request.headers,
          ...(request.body !== undefined
            ? { 'Content-Length': String(Buffer.byteLength(request.body)) }
            : {}),
        },
        // pinned: the connection goes to the address that was checked
        lookup: (_host, lookupOptions, callback) => {
          if ((lookupOptions as { all?: boolean })?.all) {
            (callback as any)(null, [{ address, family: addressFamily }]);
          } else {
            callback(null, address, addressFamily);
          }
        },
      },
      res => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            const tooLarge = new OutboundUrlError('response is too large');
            reject(tooLarge);
            req.destroy(tooLarge);
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () =>
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
        res.on('error', reject);
      },
    );
    req.setTimeout(timeoutMs, () =>
      req.destroy(new OutboundUrlError('request timed out')),
    );
    req.on('error', reject);
    req.end(request.body);
  });
}

/** The production transport. */
export const defaultOutboundHttp: OutboundHttp = (url, request) =>
  guardedRequest(url, request);

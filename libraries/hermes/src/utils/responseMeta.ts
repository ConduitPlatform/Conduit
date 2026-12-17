import type { Response } from 'express';

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
]);

// Cookies go through setCookies/removeCookies so they pass the cookie option handling.
const FORBIDDEN = new Set(['set-cookie', 'set-cookie2']);

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export interface ResponseMeta {
  statusCode?: number;
  headers: Record<string, string>;
}

export function parseStatusCode(value: unknown): number | undefined {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 200 &&
    value <= 599
    ? value
    : undefined;
}

export function parseResponseHeaders(value: unknown): Record<string, string> {
  let raw = value;
  if (typeof raw === 'string') {
    if (raw === '') return {};
    try {
      raw = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [name, headerValue] of Object.entries(raw)) {
    const key = name.toLowerCase();
    if (
      typeof headerValue !== 'string' ||
      !HEADER_NAME.test(name) ||
      FORBIDDEN.has(key) ||
      HOP_BY_HOP.has(key) ||
      /[\r\n]/.test(headerValue)
    ) {
      continue;
    }
    out[name] = headerValue;
  }
  return out;
}

export function extractResponseMeta(r: unknown): ResponseMeta {
  const source = (r ?? {}) as { statusCode?: unknown; headers?: unknown };
  return {
    statusCode: parseStatusCode(source.statusCode),
    headers: parseResponseHeaders(source.headers),
  };
}

export function applyResponseMeta(res: Response, meta: ResponseMeta) {
  for (const [name, value] of Object.entries(meta.headers)) res.setHeader(name, value);
  if (meta.statusCode !== undefined) res.status(meta.statusCode);
}

/** Removes the transport-only fields from a body that is the handler's response object itself. */
export function stripResponseMeta(body: Record<string, unknown>, meta: ResponseMeta) {
  if (meta.statusCode !== undefined) delete body.statusCode;
  if (meta.statusCode !== undefined || Object.keys(meta.headers).length > 0) {
    delete body.headers;
  }
}

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  extractResponseMeta,
  parseResponseHeaders,
  parseStatusCode,
  stripResponseMeta,
} from './responseMeta.js';

describe('responseMeta', () => {
  it('accepts only integer statuses from 200 to 599', () => {
    assert.equal(parseStatusCode(400), 400);
    for (const v of [0, 100, 600, 400.5, '400', null, undefined]) {
      assert.equal(parseStatusCode(v), undefined);
    }
  });

  it('parses JSON-encoded headers and drops unsafe ones', () => {
    assert.deepEqual(
      parseResponseHeaders(
        JSON.stringify({
          'Cache-Control': 'no-store',
          'set-cookie': 'a=b',
          Upgrade: 'websocket',
          'X-Inject': 'a\r\nSet-Cookie: x=y',
          'X-Num': 1,
          'Content-Type': 'text/html',
          Location: 'https://evil.example',
          'Access-Control-Allow-Origin': '*',
          'Content-Length': '0',
        }),
      ),
      { 'Cache-Control': 'no-store' },
    );
    assert.deepEqual(parseResponseHeaders('not json'), {});
    assert.deepEqual(parseResponseHeaders(''), {});
    assert.deepEqual(parseResponseHeaders(['a']), {});
  });

  it('honors status and headers only for an envelope with a result or redirect', () => {
    const flat = { statusCode: 302, headers: { 'X-A': 'b' }, title: 'doc' };
    assert.deepEqual(extractResponseMeta(flat), { headers: {} });
    assert.equal(extractResponseMeta({ ...flat, result: '{}' }).statusCode, 302);
    assert.equal(
      extractResponseMeta({ ...flat, redirect: 'https://a.io' }).statusCode,
      302,
    );
  });

  it('strips metadata only when it was applied', () => {
    const body: Record<string, unknown> = { statusCode: 400, headers: { a: 'b' }, x: 1 };
    stripResponseMeta(body, { statusCode: 400, headers: { a: 'b' } });
    assert.deepEqual(body, { x: 1 });
    const other: Record<string, unknown> = { headers: 'keep', x: 1 };
    stripResponseMeta(other, { headers: {} });
    assert.deepEqual(other, { headers: 'keep', x: 1 });
  });
});

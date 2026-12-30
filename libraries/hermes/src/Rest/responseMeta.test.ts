import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import {
  ConduitRouteActions,
  type ConduitGrpcSdk,
  type ConduitRouteReturnDefinition,
} from '@conduitplatform/grpc-sdk';
import { RestController } from './Rest.js';
import { ConduitRoute } from '../classes/index.js';

const returnType = { name: 'R', fields: 'String' } as ConduitRouteReturnDefinition;
let respond: () => unknown = () => ({});
let server: Server;
let base: string;

before(async () => {
  // the constructor wires up the schema registry, which needs a bus
  const controller = Object.create(RestController.prototype) as RestController;
  Object.assign(controller, {
    _privateHeaders: [],
    _localMiddlewares: new Map(),
    _registeredRoutes: new Map(),
    grpcSdk: {} as ConduitGrpcSdk,
  });
  const app = express();
  const route = (action: ConduitRouteActions, path: string) =>
    new ConduitRoute({ action, path, name: path }, returnType, async () => respond());
  app.post('/x', controller.constructHandler(route(ConduitRouteActions.POST, '/x')));
  app.get('/g', controller.constructHandler(route(ConduitRouteActions.GET, '/g')));
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
});

const post = () => fetch(`${base}/x`, { method: 'POST', redirect: 'manual' });

describe('route response status and headers', () => {
  it('answers with the status, headers and a flat JSON body', async () => {
    const body = JSON.stringify({ error: 'invalid_grant', error_description: 'expired' });
    respond = () => ({
      statusCode: 400,
      headers: JSON.stringify({ 'Cache-Control': 'no-store', Pragma: 'no-cache' }),
      result: body,
    });
    const res = await post();
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('pragma'), 'no-cache');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(await res.text(), body);
  });

  it('supports WWW-Authenticate on 401 with an object headers map', async () => {
    respond = () => ({
      statusCode: 401,
      headers: { 'WWW-Authenticate': 'Bearer error="invalid_token"' },
      result: JSON.stringify({ error: 'invalid_token' }),
    });
    const res = await post();
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('www-authenticate'), 'Bearer error="invalid_token"');
  });

  it('treats statusCode and headers of a flat body as data', async () => {
    respond = () => ({ statusCode: 202, headers: { 'X-A': 'b' }, ok: true });
    const res = await post();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-a'), null);
    assert.deepEqual(await res.json(), {
      statusCode: 202,
      headers: { 'X-A': 'b' },
      ok: true,
    });
  });

  it('refuses Content-Type, Location, Access-Control-* and Content-Length headers', async () => {
    respond = () => ({
      headers: JSON.stringify({
        'Content-Type': 'text/html',
        Location: 'https://evil.example',
        'Access-Control-Allow-Origin': '*',
        'Content-Length': '1',
        'X-Ok': 'yes',
      }),
      result: JSON.stringify({ a: 1 }),
    });
    const res = await post();
    assert.equal(res.headers.get('location'), null);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    assert.match(res.headers.get('content-type') ?? '', /json/);
    assert.equal(res.headers.get('x-ok'), 'yes');
    assert.deepEqual(await res.json(), { a: 1 });
  });

  it('refuses Set-Cookie, hop-by-hop, non-string and malformed headers', async () => {
    respond = () => ({
      headers: JSON.stringify({
        'Set-Cookie': 'sid=1',
        Connection: 'close',
        'Transfer-Encoding': 'chunked',
        'X-Num': 5,
        'Bad Name': 'v',
        'X-Ok': 'yes',
      }),
      result: JSON.stringify({ a: 1 }),
    });
    const res = await post();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('set-cookie'), null);
    assert.equal(res.headers.get('x-num'), null);
    assert.equal(res.headers.get('x-ok'), 'yes');
    assert.deepEqual(await res.json(), { a: 1 });
  });

  it('ignores out-of-range status codes', async () => {
    respond = () => ({ statusCode: 99, result: JSON.stringify({ a: 1 }) });
    assert.equal((await post()).status, 200);
    respond = () => ({ statusCode: 700, result: JSON.stringify({ a: 1 }) });
    assert.equal((await post()).status, 200);
  });

  it('still sets cookies through setCookies', async () => {
    respond = () => ({
      statusCode: 201,
      setCookies: [{ name: 'c', value: 'v', options: { path: '' } }],
      result: JSON.stringify({ a: 1 }),
    });
    const res = await post();
    assert.equal(res.status, 201);
    assert.match(res.headers.get('set-cookie') ?? '', /^c=v/);
  });

  it('uses the status for redirects only when it is a redirect status', async () => {
    respond = () => ({ redirect: 'https://example.com/', statusCode: 303 });
    let res = await post();
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), 'https://example.com/');
    respond = () => ({ redirect: 'https://example.com/', statusCode: 200 });
    res = await post();
    assert.equal(res.status, 302);
  });

  it('defaults to 200 and no-store', async () => {
    respond = () => ({ result: JSON.stringify({ a: 1 }) });
    const res = await post();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });
});

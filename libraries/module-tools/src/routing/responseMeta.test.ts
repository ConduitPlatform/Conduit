import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ConduitRouteActions } from '@conduitplatform/grpc-sdk';
import { RoutingManager } from '../../dist/index.esm.js';

type Handler = (call: any, cb: any) => void;

async function respond(response: unknown) {
  let routes: Record<string, Handler> = {};
  (RoutingManager as any).ClientController = { setRoutes: (r: any) => (routes = r) };
  const router: any = { register: async () => {} };
  const manager = new RoutingManager(router, {} as any);
  manager.route(
    { action: ConduitRouteActions.POST, path: '/x', name: 'Foo', hydrateUser: false },
    { name: 'R', fields: 'String' } as any,
    async () => response as any,
  );
  await manager.registerRoutes();
  const call = {
    request: {
      path: '/x',
      context: '{}',
      params: '',
      cookies: '',
      urlParams: '',
      queryParams: '',
      bodyParams: '',
      headers: '',
    },
  };
  return new Promise<any>((resolve, reject) =>
    routes['Foo'](call, (err: any, res: any) => (err ? reject(err) : resolve(res))),
  );
}

describe('router response status and headers', () => {
  it('forwards statusCode and JSON-encoded headers next to the result', async () => {
    const res = await respond({
      statusCode: 401,
      headers: { 'WWW-Authenticate': 'Bearer', 'X-N': 1 },
      result: { error: 'invalid_token' },
    });
    assert.equal(res.statusCode, 401);
    assert.deepEqual(JSON.parse(res.headers), { 'WWW-Authenticate': 'Bearer' });
    assert.equal(res.result, '{"error":"invalid_token"}');
  });

  it('keeps a string result untouched', async () => {
    const res = await respond({
      statusCode: 400,
      headers: { 'Cache-Control': 'no-store' },
      result: JSON.stringify({ error: 'invalid_grant' }),
    });
    assert.equal(res.result, '{"error":"invalid_grant"}');
    assert.equal(res.statusCode, 400);
  });

  it('treats statusCode and headers of a flat body as data', async () => {
    const res = await respond({ statusCode: 400, headers: { A: 'b' }, error: 'x' });
    assert.equal(res.result, '{"statusCode":400,"headers":{"A":"b"},"error":"x"}');
    assert.equal(res.statusCode, undefined);
    assert.equal(res.headers, undefined);
  });

  it('forwards the metadata of a redirect', async () => {
    const res = await respond({
      redirect: 'https://a.io/',
      statusCode: 303,
      headers: { 'X-A': 'b' },
    });
    assert.equal(res.statusCode, 303);
    assert.deepEqual(JSON.parse(res.headers), { 'X-A': 'b' });
  });

  it('does not set them for ordinary responses', async () => {
    const res = await respond({ result: { a: 1 } });
    assert.equal(res.statusCode, undefined);
    assert.equal(res.headers, undefined);
  });
});

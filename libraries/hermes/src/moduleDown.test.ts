import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it, mock } from 'node:test';
import { Server, ServerCredentials } from '@grpc/grpc-js';
import winston from 'winston';
import { ConduitGrpcSdk, ConduitRouteActions } from '@conduitplatform/grpc-sdk';
import { ConduitRoutingController, grpcToConduitRoute, RouteT } from './index.js';

const logged: string[] = [];
const log = (entry: unknown) =>
  void logged.push(entry instanceof Error ? (entry.stack ?? entry.message) : `${entry}`);
const logger = {
  log: () => {},
  info: () => {},
  warn: log,
  error: log,
  winston: winston.createLogger({ silent: true }),
};
mock.getter(ConduitGrpcSdk, 'Logger', () => logger);

/** Stands in for Redis: the streams adapter only needs its calls to stay pending. */
function fakeRedis() {
  const client: any = new EventEmitter();
  Object.assign(client, {
    status: 'ready',
    options: {},
    duplicate: fakeRedis,
    subscribe: async () => {},
    publish: async () => 0,
    xadd: async () => '0-1',
    xread: () => new Promise(() => {}),
    quit: async () => {},
    set: async () => 'OK',
    get: async () => null,
    disconnect: () => {},
  });
  return client;
}

const NEUTRAL = 'Service temporarily unavailable';

describe('requests to a module that is down', () => {
  const controller = new ConduitRoutingController(0, 0, '', {
    redisManager: { getUnprefixedClient: fakeRedis, prefix: '' },
    bus: { subscribe: () => {} },
    waitForExistence: () => new Promise<void>(() => {}),
  } as unknown as ConduitGrpcSdk);
  let http: string;
  let sockets: string;
  let address: string;

  before(async () => {
    // an address that nothing listens on
    const unused = new Server();
    const port = await new Promise<number>((resolve, reject) =>
      unused.bindAsync('127.0.0.1:0', ServerCredentials.createInsecure(), (err, p) =>
        err ? reject(err) : resolve(p),
      ),
    );
    unused.forceShutdown();
    address = `127.0.0.1:${port}`;

    controller.initRest();
    controller.initGraphQL();
    controller.initMCP();
    controller.initSockets();
    const returns = { name: 'Items', fields: '{"a":"String"}' };
    const events = JSON.stringify({
      connect: { grpcFunction: 'connect' },
      message: { grpcFunction: 'message' },
      disconnect: { grpcFunction: 'disconnect' },
    });
    const routes = [
      { options: { path: '/items', action: ConduitRouteActions.GET }, returns },
      { options: { path: '/items', action: ConduitRouteActions.POST }, returns },
      { options: { path: '/' }, grpcFunction: 'auth' },
      { options: { path: '/open' }, events },
      { options: { path: '/guarded', middlewares: ['auth'] }, events },
    ].map(route => ({ grpcFunction: 'handler', ...route })) as unknown as RouteT[];
    controller.registerRoutes(
      grpcToConduitRoute('Router', { routes, routerUrl: address }, 'mod'),
      address,
    );
    const { server } = controller;
    if (!server.listening) await new Promise(r => server.once('listening', r));
    http = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { httpServer } = (controller as any)._socketRouter;
    if (!httpServer.listening) await new Promise(r => httpServer.once('listening', r));
    sockets = `http://127.0.0.1:${httpServer.address().port}/realtime/?EIO=4&transport=polling`;
    const graphql = (controller as any)._graphQLRouter;
    graphql.refreshGQLServer();
    while (!graphql._apollo) await new Promise(r => setTimeout(r, 10));
  });

  after(() => {
    controller.stopSockets();
    controller.stopMCP();
    controller.stopGraphQL();
    controller.stopRest();
    controller.server.close();
  });

  beforeEach(() => void (logged.length = 0));

  /** The client gets the neutral text only, and the log says what failed. */
  function check(answer: string) {
    assert.ok(answer.includes(NEUTRAL), answer);
    assert.doesNotMatch(answer, /ECONNREFUSED|127\.0\.0\.1/);
    assert.ok(
      logged.some(line => line.includes(address)),
      `not logged: ${logged}`,
    );
  }

  const post = (path: string, body: object) =>
    fetch(http + path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(body),
    });

  it('get a neutral answer over REST', async () => {
    const res = await fetch(`${http}/mod/items`);
    assert.equal(res.status, 503);
    const body = await res.text();
    check(body);
    assert.deepEqual(JSON.parse(body), {
      name: 'SERVICE_UNAVAILABLE',
      status: 503,
      message: NEUTRAL,
    });
  });

  for (const query of ['{ getModItems { a } }', 'mutation { postModItems { a } }']) {
    it(`get a neutral answer over GraphQL: ${query}`, async () => {
      const body = await (await post('/graphql', { query })).text();
      check(body);
      assert.equal(JSON.parse(body).errors[0].extensions.code, 503);
    });
  }

  it('get a neutral answer over MCP', async () => {
    const res = await post('/mcp?modules=mod', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'get_mod_items', arguments: {} },
    });
    check(await res.text());
  });

  /** Everything the server sends to a socket of the namespace until `done`. */
  async function socket(namespace: string, done: string, event?: string) {
    const poll = async () => (await fetch(url)).text();
    let url = sockets;
    const { sid } = JSON.parse((await poll()).slice(1));
    url += `&sid=${sid}`;
    const send = (packet: string) => fetch(url, { method: 'POST', body: packet });
    await send(`40${namespace},`);
    if (event) await send(`42${namespace},["${event}"]`);
    let received = '';
    while (!received.includes(done)) received += await poll();
    await send('1');
    return received;
  }

  it('get a neutral answer when a socket connects or sends an event', async () => {
    check(await socket('/mod/open', 'conduit_error'));
    logged.length = 0;
    check(await socket('/mod/open', 'conduit_error', 'message'));
  });

  it('get a neutral answer when the middleware of a socket fails', async () => {
    check(await socket('/mod/guarded', '44/mod/guarded'));
  });
});

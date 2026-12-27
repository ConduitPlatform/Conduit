import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { request, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import bcrypt from 'bcrypt';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ConduitRoutingController } from '@conduitplatform/hermes';
import { ConfigController } from '@conduitplatform/module-tools';
import { SecurityAdmin } from '../admin/security.js';
import { Client } from '../models/index.js';
import { ClientValidator } from './handlers/client-validation/index.js';
import { clientCacheKey } from './clientValidation.logic.js';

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
    disconnect: () => {},
  });
  return client;
}

const HANDSHAKE = '/realtime/?EIO=4&transport=polling';
const GOOD = 'https://app.example.com';
const BAD = 'https://app.example.org';

const clients: Record<string, Record<string, string>> = {
  web: { platform: 'WEB', domain: '*.example.com', clientSecret: 'unused' },
  native: { platform: 'ANDROID', clientSecret: bcrypt.hashSync('s3cret', 4) },
};

describe('client validation over HTTP and sockets', () => {
  let router: ConduitRoutingController;
  let validator: ClientValidator;
  let httpPort: number;
  let socketPort: number;
  const cache = new Map<string, string>();
  const failing = { cache: false, database: false, clear: false };
  const downstream: Record<string, unknown>[] = [];
  const unhandled: unknown[] = [];
  const track = (reason: unknown) => unhandled.push(reason);

  const grpcSdk = {
    redisManager: { prefix: 'test:', getUnprefixedClient: fakeRedis },
    database: {},
    state: {
      getKey: async (key: string) => {
        if (failing.cache) throw new Error('redis unavailable');
        return cache.get(key) ?? null;
      },
      setKey: async (key: string, value: string) => {
        cache.set(key, value);
      },
      clearKey: async (key: string) => {
        if (failing.clear) throw new Error('redis unavailable');
        cache.delete(key);
      },
    },
  } as unknown as ConduitGrpcSdk;

  const port = async (server: Server) => {
    if (!server.listening) await new Promise(r => server.once('listening', r));
    return (server.address() as AddressInfo).port;
  };

  before(() => {
    process.on('unhandledRejection', track);
    (ConduitGrpcSdk.Logger as any).winston = { log: () => {} };
    ConfigController.getInstance().config = { security: { clientValidation: true } };
    (Client as any)._instance = {
      findOne: async ({ clientId, _id }: { clientId?: string; _id?: string }) => {
        if (failing.database) throw new Error('database unavailable');
        const id = clientId ?? _id!;
        return clients[id] ? { _id: id, clientId: id, ...clients[id] } : null;
      },
      deleteOne: async ({ _id }: { _id: string }) => {
        delete clients[_id];
      },
      findByIdAndUpdate: async (_id: string, { domain }: { domain: string }) => {
        clients[_id] = { ...clients[_id], domain };
        return { _id, clientId: _id, ...clients[_id] };
      },
    };
  });
  after(() => process.off('unhandledRejection', track));

  beforeEach(async () => {
    cache.clear();
    failing.cache = false;
    failing.database = false;
    failing.clear = false;
    downstream.length = 0;
    router = new ConduitRoutingController(0, 0, '', grpcSdk);
    router.initSockets();
    validator = new ClientValidator(grpcSdk);
    router.registerMiddleware(validator.middleware.bind(validator), true);
    // answers the HTTP requests that pass validation
    router.registerMiddleware((req, res) => {
      downstream.push(req.headers);
      res.status(200).send(req.conduit!.clientId);
    }, false);
    httpPort = await port(router.server);
    socketPort = await port((router as any)._socketRouter.httpServer);
  });

  afterEach(async () => {
    router.stopSockets();
    router.server.close();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(unhandled.splice(0), []);
  });

  function send(
    target: number,
    path: string,
    headers: Record<string, string>,
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = request(
        { port: target, path, headers, agent: false, timeout: 2000 },
        res => {
          res.resume();
          res.on('end', () => resolve(res.statusCode!));
        },
      );
      req.on('upgrade', (res, socket) => {
        socket.destroy();
        resolve(res.statusCode!);
      });
      req.on('timeout', () => req.destroy(new Error('no response')));
      req.on('error', reject);
      req.end();
    });
  }

  const http = (headers: Record<string, string>, path = '/items') =>
    send(httpPort, path, headers);
  const socket = (headers: Record<string, string>) =>
    send(socketPort, HANDSHAKE, headers);
  const upgrade = (headers: Record<string, string>) =>
    send(socketPort, '/realtime/?EIO=4&transport=websocket', {
      ...headers,
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
    });

  /** An ordinary web request that leaves the client in the cache. */
  async function warm() {
    assert.equal(await http({ clientid: 'web', origin: GOOD }), 200);
    assert.ok(cache.has(clientCacheKey('web')));
  }

  describe('socket handshake', () => {
    it('checks the origin of a cached web client', async () => {
      await warm();
      assert.equal(await socket({ clientid: 'web', origin: GOOD }), 200);
      assert.equal(await socket({ clientid: 'web', origin: BAD }), 400);
      assert.equal(await socket({ clientid: 'web' }), 400);
      assert.equal(await socket({ clientid: 'web', host: 'api.example.com' }), 200);
    });

    it('checks the origin of a cached web client on websocket upgrade', async () => {
      await warm();
      assert.equal(await upgrade({ clientid: 'web', origin: GOOD }), 101);
      assert.equal(await upgrade({ clientid: 'web', origin: BAD }), 400);
    });

    it('checks the origin of an uncached web client', async () => {
      assert.equal(await socket({ clientid: 'web', origin: BAD }), 400);
      assert.equal(await socket({ clientid: 'web', origin: GOOD }), 200);
      cache.clear();
      assert.equal(await upgrade({ clientid: 'web', origin: GOOD }), 101);
    });

    it('refuses an unknown client', async () => {
      assert.equal(await socket({ clientid: 'nobody', origin: GOOD }), 400);
    });

    it('refuses when the cache cannot be read', async () => {
      await warm();
      failing.cache = true;
      for (const clientid of ['web', 'nobody']) {
        assert.equal(await socket({ clientid, origin: GOOD }), 400);
        assert.equal(await upgrade({ clientid, origin: GOOD }), 400);
      }
      failing.cache = false;
      assert.equal(await socket({ clientid: 'web', origin: GOOD }), 200);
    });

    it('refuses when the database cannot be read', async () => {
      failing.database = true;
      assert.equal(await socket({ clientid: 'web', origin: GOOD }), 400);
    });
  });

  describe('HTTP request', () => {
    it('checks the origin of a cached web client', async () => {
      await warm();
      assert.equal(await http({ clientid: 'web', origin: GOOD }), 200);
      assert.equal(await http({ clientid: 'web', origin: BAD }), 401);
      assert.equal(await http({ clientid: 'web', host: 'api.example.com' }), 200);
      assert.equal(await http({ clientid: 'web', host: 'api.example.org' }), 401);
    });

    it('checks the origin of an uncached web client', async () => {
      assert.equal(await http({ clientid: 'web', origin: BAD }), 401);
      assert.equal(await http({ clientid: 'web', origin: GOOD }), 200);
    });

    it('does not pass the secret on, cached or not', async () => {
      const accepted: Record<string, string>[] = [
        { clientid: 'native', clientsecret: 's3cret' },
        { clientid: 'web', clientsecret: 'x', origin: GOOD },
      ];
      for (const headers of accepted) {
        assert.equal(await http(headers), 200);
        assert.equal(await http(headers), 200);
      }
      assert.equal(downstream.length, 4);
      for (const headers of downstream) assert.ok(!('clientsecret' in headers));
    });

    it('checks the secret of other clients, cached or not', async () => {
      const headers = { clientid: 'native' };
      assert.equal(await http({ ...headers, clientsecret: 'wrong' }), 401);
      assert.equal(await http({ ...headers, clientsecret: 's3cret' }), 200);
      assert.equal(await http({ ...headers, clientsecret: 's3cret' }), 200);
      assert.equal(await http({ ...headers, clientsecret: 'wrong' }), 401);
      assert.equal(await http(headers), 401);
    });

    it('answers 401 when the cache or database cannot be read', async () => {
      const headers = { clientid: 'native', clientsecret: 's3cret' };
      failing.cache = true;
      assert.equal(await http(headers), 401);
      failing.cache = false;
      failing.database = true;
      assert.equal(await http(headers), 401);
    });

    it('checks the secret of a web client without a domain', async () => {
      clients.nodomain = { ...clients.native, platform: 'WEB' };
      const headers = { clientid: 'nodomain' };
      assert.equal(await http({ ...headers, clientsecret: 's3cret' }), 200);
      for (const name of ['undefined', 'null']) {
        assert.equal(await http({ ...headers, origin: `http://${name}` }), 401);
        assert.equal(await socket({ ...headers, origin: `http://${name}` }), 400);
      }
      assert.equal(await http({ ...headers, clientsecret: 's3cret' }), 200);
      delete clients.nodomain;
    });

    it('answers 401 when the production lookup fails', async () => {
      failing.cache = true;
      assert.equal(await http({}, '/swagger'), 401);
    });
  });

  describe('after an admin changed a client', () => {
    const admin = new SecurityAdmin(grpcSdk);
    const call = (params: object) => ({ request: { params } }) as any;
    const kept = structuredClone(clients);
    afterEach(() => Object.assign(clients, structuredClone(kept)));

    it('refuses a deleted client at once', async () => {
      await warm();
      await admin.deleteSecurityClient(call({ id: 'web' }));
      assert.equal(await http({ clientid: 'web', origin: GOOD }), 401);
      assert.equal(await socket({ clientid: 'web', origin: GOOD }), 400);
    });

    it('checks the new domain at once', async () => {
      await warm();
      await admin.updateSecurityClient(call({ id: 'web', domain: '*.example.org' }));
      assert.equal(await http({ clientid: 'web', origin: GOOD }), 401);
      assert.equal(await http({ clientid: 'web', origin: BAD }), 200);
    });

    it('answers when the cache cannot be cleared', async t => {
      const warn = t.mock.fn();
      t.mock.method(ConduitGrpcSdk.Logger, 'warn', warn);
      failing.clear = true;
      await admin.updateSecurityClient(call({ id: 'web', domain: '*.example.org' }));
      await admin.deleteSecurityClient(call({ id: 'web' }));
      assert.equal(warn.mock.callCount(), 2);
    });

    it('answers while Redis is down and its client queues commands', async t => {
      t.mock.method(ConduitGrpcSdk.Logger, 'warn', () => {});
      t.mock.method(grpcSdk.state!, 'clearKey', () => new Promise(() => {}));
      await admin.deleteSecurityClient(call({ id: 'web' }));
      assert.equal(clients.web, undefined);
    });
  });

  it('does not call next again when something further down the chain throws', async () => {
    let calls = 0;
    const req = {
      path: '/items',
      url: '/items',
      method: 'GET',
      headers: { clientid: 'web', origin: GOOD },
    };
    await assert.rejects(
      validator.middleware(req as any, {} as any, () => {
        calls++;
        throw new Error('downstream');
      }),
      /downstream/,
    );
    assert.equal(calls, 1);
  });
});

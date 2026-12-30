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

/** 0.16 has no default logger: the SDK sets one up when it is constructed. */
function silenceLogger() {
  const noop = () => {};
  (ConduitGrpcSdk as any)._Logger = {
    log: noop,
    info: noop,
    warn: noop,
    error: noop,
    winston: { log: noop },
  };
}

const HANDSHAKE = '/realtime/?EIO=4&transport=polling';
const GOOD = 'https://app.example.com';
const BAD = 'https://app.example.org';

const clients: Record<string, Record<string, string>> = {
  web: { platform: 'WEB', domain: '*.example.com', clientSecret: 'unused' },
  exact: { platform: 'WEB', domain: 'app.example.com', clientSecret: 'unused' },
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
    redisManager: { getClient: fakeRedis },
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
    silenceLogger();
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
    assert.equal(cache.size, 1);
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

    it('checks the host of a cached client with an exact domain', async () => {
      const host = 'app.example.com';
      assert.equal(await http({ clientid: 'exact', host }), 200);
      assert.equal(await socket({ clientid: 'exact', host: `${host}:3001` }), 200);
      assert.equal(await socket({ clientid: 'exact', host: 'api.example.com' }), 400);
      assert.equal(await socket({ clientid: 'exact', origin: BAD }), 400);
    });

    it('checks the origin of an uncached web client', async () => {
      const headers = { clientid: 'web' };
      assert.equal(await socket({ ...headers, origin: BAD }), 400);
      assert.equal(await socket({ ...headers, origin: GOOD }), 200);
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

    it('accepts an uncached web client without a secret', async () => {
      assert.equal(await http({ clientid: 'web', origin: GOOD }), 200);
      cache.clear();
      assert.equal(await http({ clientid: 'web', origin: BAD }), 401);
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

    it('answers 401 when the production lookup fails', async () => {
      failing.cache = true;
      assert.equal(await http({}, '/swagger'), 401);
    });
  });

  describe('wildcard domains', () => {
    const accepted = [
      'https://app.example.com',
      'http://a.b.example.com',
      'https://example.com',
      'app.example.com',
      'example.com',
    ];
    const refused = [
      'https://otherexample.com',
      'otherexample.com',
      'https://app.example.com:8443',
      'https://example.com.example.org',
      'null',
    ];

    it('matches whole labels only, cached or not', async () => {
      for (const origin of refused) {
        assert.equal(await http({ clientid: 'web', origin }), 401, origin);
        assert.equal(await socket({ clientid: 'web', origin }), 400, origin);
      }
      for (const origin of accepted) {
        cache.clear();
        assert.equal(await http({ clientid: 'web', origin }), 200, origin);
        assert.equal(await socket({ clientid: 'web', origin }), 200, origin);
      }
      for (const origin of refused) {
        assert.equal(await http({ clientid: 'web', origin }), 401, origin);
        assert.equal(await socket({ clientid: 'web', origin }), 400, origin);
      }
      assert.equal(await http({ clientid: 'web', host: 'otherexample.com' }), 401);
      assert.equal(await http({ clientid: 'web', host: 'example.com:3000' }), 200);
    });
  });

  it('does not pass the secret on, cached or not', async () => {
    const headers = { clientid: 'native', clientsecret: 's3cret' };
    assert.equal(await http(headers), 200);
    assert.equal(await http(headers), 200);
    assert.equal(downstream.length, 2);
    for (const passed of downstream) assert.ok(!('clientsecret' in passed));
  });

  describe('after an admin changed a client', () => {
    const admin = new SecurityAdmin(grpcSdk);
    const call = (params: object) => ({ request: { params } }) as any;
    const kept = structuredClone(clients);
    beforeEach(async () => {
      assert.equal(await http({ clientid: 'web', origin: GOOD }), 200);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(cache.size, 1);
    });
    afterEach(() => Object.assign(clients, structuredClone(kept)));

    it('refuses a deleted client at once', async () => {
      await admin.deleteSecurityClient(call({ id: 'web' }));
      assert.equal(await http({ clientid: 'web', origin: GOOD }), 401);
      assert.equal(await socket({ clientid: 'web', origin: GOOD }), 400);
    });

    it('checks the new domain at once', async () => {
      await admin.updateSecurityClient(call({ id: 'web', domain: '*.example.org' }));
      assert.equal(await http({ clientid: 'web', origin: GOOD }), 401);
      assert.equal(await http({ clientid: 'web', origin: BAD }), 200);
    });

    it('answers when the cache cannot be cleared', async () => {
      failing.clear = true;
      await admin.updateSecurityClient(call({ id: 'web', domain: '*.example.org' }));
      await admin.deleteSecurityClient(call({ id: 'web' }));
      assert.equal(clients.web, undefined);
    });

    it('answers while Redis is down and its client queues commands', async t => {
      t.mock.method(grpcSdk.state!, 'clearKey', () => new Promise(() => {}));
      await admin.deleteSecurityClient(call({ id: 'web' }));
      assert.equal(clients.web, undefined);
    });
  });

  describe('cache keys', () => {
    it('accepts only registered client IDs', async () => {
      cache.set('other', 'x,ANDROID,undefined');
      const headers = { clientid: 'other', clientsecret: 'x' };
      assert.equal(await http(headers), 401);
      assert.equal(await socket(headers), 400);
    });

    it('ignores entries written before the upgrade', async () => {
      cache.set('native', 'old,ANDROID,undefined');
      assert.equal(await http({ clientid: 'native', clientsecret: 'old' }), 401);
    });

    it('caches a digest of the secret', async () => {
      assert.equal(await http({ clientid: 'native', clientsecret: 's3cret' }), 200);
      assert.equal(cache.size, 1);
      assert.doesNotMatch([...cache].join(), /s3cret|native/);
    });

    it('caches a web client that sends no secret', async () => {
      const headers = { clientid: 'web', origin: GOOD };
      assert.equal(await http(headers), 200);
      failing.database = true;
      assert.equal(await http(headers), 200);
      assert.equal(await socket(headers), 200);
    });

    it('refuses client IDs that are overlong or not a string', async () => {
      clients['a'.repeat(129)] = clients.native;
      const headers = { clientid: 'a'.repeat(129), clientsecret: 's3cret' };
      assert.equal(await http(headers), 401);
      for (const clientid of [['native'], ['native', 'x'], '']) {
        let failure: unknown;
        await validator.middleware(
          {
            path: '/items',
            url: '/items',
            method: 'GET',
            headers: { clientid, clientsecret: 's3cret' },
          } as any,
          {} as any,
          error => (failure = error),
        );
        assert.ok(failure);
      }
      delete clients['a'.repeat(129)];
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

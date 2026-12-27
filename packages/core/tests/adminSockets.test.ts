import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { request, type Server } from 'node:http';
import { registerHooks } from 'node:module';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import jwt from 'jsonwebtoken';
import './resolveTsSources.ts';

// See adminMiddleware.test.ts.
const modelsStub =
  'data:text/javascript,' +
  encodeURIComponent(
    ['Admin', 'AdminApiToken', 'AdminTwoFactorSecret']
      .map(name => `export const ${name} = { getInstance() { throw new Error(); } };`)
      .join(''),
  );

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith('/models/index.js') && context.parentURL?.endsWith('.ts')) {
      return { url: modelsStub, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { getAdminMiddleware } =
  await import('../src/admin/middleware/Admin.middleware.ts');
const { getAuthMiddleware } = await import('../src/admin/middleware/Auth.middleware.ts');
const { buildRealtimeTicketClaims } = await import('../src/admin/realtime/ticket.ts');
const { Admin } = (await import(modelsStub)) as { Admin: { getInstance: () => unknown } };
const { ConfigController } = await import('@conduitplatform/module-tools');
const { ConduitRoutingController } = await import('@conduitplatform/hermes');
const { ConduitGrpcSdk } = await import('@conduitplatform/grpc-sdk');

const SECRET = 'admin-sockets-test-secret';
const MASTER_KEY = 'admin-sockets-test-master';
const POLLING = '/realtime/?EIO=4&transport=polling';
const WEBSOCKET = '/realtime/?EIO=4&transport=websocket';

const admins: Record<string, object> = {
  admin: { _id: 'admin', tokenVersion: 0 },
  newcomer: { _id: 'newcomer', tokenVersion: 0, passwordChangeRequired: true },
};
const sign = (claims: object, secret = SECRET) =>
  `Bearer ${jwt.sign(claims, secret, { expiresIn: 60 })}`;

/** Stands in for Redis: the streams adapter only needs its calls to stay pending. */
function fakeRedis(): any {
  return Object.assign(new EventEmitter(), {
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
}

async function portOf(server: Server) {
  if (!server.listening) await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

function send(port: number, path: string, headers: Record<string, string>) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ port, path, headers, agent: false, timeout: 2000 }, res => {
      let body = '';
      res.on('data', chunk => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode!, body }));
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode!, body: '' });
    });
    req.on('timeout', () => req.destroy(new Error('no response')));
    req.on('error', reject);
    req.end();
  });
}

const upgradeHeaders = {
  connection: 'Upgrade',
  upgrade: 'websocket',
  'sec-websocket-version': '13',
  'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
};

describe('admin middlewares over HTTP and sockets', () => {
  const env: Record<string, string> = { mode: 'production' };
  const configManager = { get: async () => ({ env: env.mode }) };
  let router: InstanceType<typeof ConduitRoutingController>;
  let httpPort: number;
  let socketPort: number;
  let previousMasterKey: string | undefined;

  before(async () => {
    previousMasterKey = process.env.MASTER_KEY;
    process.env.MASTER_KEY = MASTER_KEY;
    (ConduitGrpcSdk.Logger as any).winston = { log: () => {} };
    ConfigController.getInstance().config = { auth: { tokenSecret: SECRET } };
    Admin.getInstance = () => ({
      findOne: async ({ _id }: { _id: string }) => admins[_id] ?? null,
    });
    const grpcSdk = {
      redisManager: { prefix: 'test:', getUnprefixedClient: fakeRedis },
    } as any;
    router = new ConduitRoutingController(0, 0, '', grpcSdk);
    router.initSockets();
    // as AdminModule registers them
    router.registerMiddleware((req, _res, next) => {
      req.conduit = {};
      next();
    }, true);
    router.registerMiddleware(getAdminMiddleware(configManager), true);
    router.registerMiddleware(getAuthMiddleware(grpcSdk, configManager), true);
    router.registerMiddleware((_req, res) => void res.status(200).end(), false);
    httpPort = await portOf(router.server);
    socketPort = await portOf((router as any)._socketRouter.httpServer);
  });
  after(() => {
    if (previousMasterKey === undefined) delete process.env.MASTER_KEY;
    else process.env.MASTER_KEY = previousMasterKey;
    router.stopSockets();
    router.server.close();
  });

  /** What each transport says to the same credentials; sockets answer 200/101 or 400. */
  async function outcomes(headers: Record<string, string>) {
    return {
      http: (await send(httpPort, '/items', headers)).status,
      polling: (await send(socketPort, POLLING, headers)).status,
      websocket: (await send(socketPort, WEBSOCKET, { ...headers, ...upgradeHeaders }))
        .status,
    };
  }

  const masterkey = MASTER_KEY;
  const session = sign({ id: 'admin', tv: 0 });

  it('accepts an admin session with the master key', async () => {
    assert.deepEqual(await outcomes({ masterkey, authorization: session }), {
      http: 200,
      polling: 200,
      websocket: 101,
    });
  });

  const refused: [string, Record<string, string>][] = [
    ['nothing', {}],
    ['the master key only', { masterkey }],
    ['a wrong master key only', { masterkey: 'wrong' }],
    ['no Bearer prefix', { masterkey, authorization: session.slice(7) }],
    [
      'a token signed with another secret',
      { masterkey, authorization: sign({ id: 'admin', tv: 0 }, 'other') },
    ],
    ['a revoked session', { masterkey, authorization: sign({ id: 'admin', tv: 1 }) }],
    ['an unknown admin', { masterkey, authorization: sign({ id: 'gone', tv: 0 }) }],
    [
      'a session waiting for its second factor',
      { masterkey, authorization: sign({ id: 'admin', tv: 0, twoFaRequired: true }) },
    ],
    [
      'an admin who has to change the password',
      { masterkey, authorization: sign({ id: 'newcomer', tv: 0 }) },
    ],
  ];
  for (const [name, headers] of refused) {
    it(`refuses ${name}`, async () => {
      for (const mode of ['production', 'development']) {
        env.mode = mode;
        const seen = await outcomes(headers);
        assert.ok(seen.http === 401 || seen.http === 403, `HTTP ${seen.http}`);
        assert.equal(seen.polling, 400);
        assert.equal(seen.websocket, 400);
      }
      env.mode = 'production';
    });
  }

  it('accepts a realtime ticket for the handshake only', async () => {
    const authorization = sign(buildRealtimeTicketClaims('admin'));
    assert.equal((await outcomes({ authorization })).websocket, 101);
    assert.ok((await outcomes({ masterkey, authorization })).http >= 400);
    const { body } = await send(socketPort, POLLING, { authorization });
    const { sid } = JSON.parse(body.slice(1));
    const follow = await send(socketPort, `${POLLING}&sid=${sid}`, {
      masterkey,
      authorization,
    });
    assert.equal(follow.status, 400);
  });

  it('checks every polling request of a session', async () => {
    const good = { masterkey, authorization: session };
    const { body } = await send(socketPort, POLLING, good);
    const { sid } = JSON.parse(body.slice(1));
    const path = `${POLLING}&sid=${sid}`;
    assert.equal((await send(socketPort, path, {})).status, 400);
    assert.equal((await send(socketPort, path, { masterkey })).status, 400);
    // a held poll is not answered: the middlewares let it through
    await assert.rejects(send(socketPort, path, good), /no response/);
  });

  it('gives no socket the exclusions of HTTP paths', async () => {
    env.mode = 'development';
    for (const path of ['/ready', '/live', '/login', '/graphql', '/swagger']) {
      const answer = await send(socketPort, `/realtime${path}/?EIO=4&transport=polling`, {
        masterkey,
      });
      assert.equal(answer.status, 400, path);
    }
    env.mode = 'production';
  });
});

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { get, Server } from 'node:http';
import { AddressInfo, connect } from 'node:net';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import express, { NextFunction, Request, Response } from 'express';
import type { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ConduitSocket } from '../interfaces/index.js';
import { SocketController } from './Socket.js';

type Middleware = (req: Request, res: Response, next: NextFunction) => unknown;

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

const tick = () => new Promise(resolve => setImmediate(resolve));

describe('socket handshake global middlewares', () => {
  let controller: SocketController;
  let port: number;
  const unhandled: unknown[] = [];
  const track = (reason: unknown) => unhandled.push(reason);
  const delay = (ms = 50) => new Promise(resolve => setTimeout(resolve, ms));

  before(() => {
    process.on('unhandledRejection', track);
    process.on('uncaughtException', track);
  });
  after(() => {
    process.off('unhandledRejection', track);
    process.off('uncaughtException', track);
  });

  beforeEach(async () => {
    const grpcSdk = {
      redisManager: { prefix: 'test:', getUnprefixedClient: fakeRedis },
    } as unknown as ConduitGrpcSdk;
    controller = new SocketController(0, grpcSdk, express());
    const server = (controller as unknown as { httpServer: Server }).httpServer;
    if (!server.listening) await new Promise(r => server.once('listening', r));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    controller.shutDown();
    await tick();
    assert.deepEqual(unhandled.splice(0), []);
  });

  function handshake(): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = get(
        `http://127.0.0.1:${port}/realtime/?EIO=4&transport=polling`,
        { agent: false, timeout: 2000 },
        res => {
          res.resume();
          res.on('end', () => resolve(res.statusCode!));
        },
      );
      req.on('timeout', () => req.destroy(new Error('handshake got no response')));
      req.on('error', reject);
    });
  }

  function register(...middlewares: Middleware[]) {
    for (const middleware of middlewares) {
      controller.registerGlobalMiddleware(middleware);
    }
  }

  const pass: Middleware = (_req, _res, next) => next();

  it('accepts the handshake when every middleware passes', async () => {
    register(pass, async (_req, _res, next) => next());
    assert.equal(await handshake(), 200);
  });

  const failing: [string, Middleware][] = [
    [
      'throws',
      () => {
        throw new Error('boom');
      },
    ],
    [
      'rejects',
      async () => {
        await tick();
        throw new Error('boom');
      },
    ],
    ['rejects without a reason', () => Promise.reject()],
  ];

  for (const [name, middleware] of failing) {
    it(`refuses the handshake when a middleware ${name}`, async () => {
      register(middleware);
      assert.equal(await handshake(), 400);
      // the server keeps serving
      assert.equal(await handshake(), 400);
    });

    it(`refuses when a middleware ${name} after an asynchronous one`, async () => {
      register(async (_req, _res, next) => {
        await tick();
        next();
      }, middleware);
      assert.equal(await handshake(), 400);
    });
  }

  it('gives middlewares shared with HTTP the original url', async () => {
    let seen: string | undefined;
    register((req, _res, next) => {
      seen = req.originalUrl;
      next();
    });
    assert.equal(await handshake(), 200);
    assert.equal(seen, '/realtime/?EIO=4&transport=polling');
  });

  it('refuses the handshake when a middleware answers the request itself', async () => {
    let later = 0;
    register(
      (_req, res) => res.status(401).json({ message: 'no token' }),
      (_req, _res, next) => {
        later++;
        next();
      },
    );
    assert.equal(await handshake(), 400);
    assert.equal(later, 0);
  });

  it('does not run later middlewares or answer twice after a failure', async () => {
    let later = 0;
    register(
      async (_req, _res, next) => {
        setImmediate(next);
        throw new Error('boom');
      },
      (_req, _res, next) => {
        later++;
        next();
      },
    );
    assert.equal(await handshake(), 400);
    await tick();
    assert.equal(later, 0);
  });

  it('keeps the first outcome when a middleware fails after calling next', async () => {
    register(async (_req, _res, next) => {
      next();
      throw new Error('boom');
    });
    assert.equal(await handshake(), 200);
  });

  /** Sends a websocket upgrade and closes the connection when `until` settles. */
  async function resetUpgrade(path: string, until: Promise<unknown>) {
    const client = connect(port, '127.0.0.1', () =>
      client.write(
        `GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\n` +
          'Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
      ),
    );
    client.on('error', () => {});
    await until;
    client.resetAndDestroy();
    await delay();
  }

  const outcomes: [string, Error | undefined][] = [
    ['passes', undefined],
    ['refuses', new Error('no')],
  ];
  for (const [outcome, error] of outcomes) {
    it(`handles a closed connection when the middleware later ${outcome}`, async () => {
      let resume = () => {};
      let entered = () => {};
      const started = new Promise<void>(resolve => (entered = resolve));
      register((_req, _res, next) => {
        resume = () => next(error);
        entered();
      });
      await resetUpgrade('/realtime/?EIO=4&transport=websocket', started);
      resume();
      await delay();
      assert.deepEqual(unhandled, []);
    });
  }

  it('handles a closed connection on another path', async () => {
    await resetUpgrade('/elsewhere', delay(20));
    assert.deepEqual(unhandled, []);
  });

  it('refuses a namespace connection with invalid handshake auth', async () => {
    controller.registerConduitSocket(new ConduitSocket({ path: '/ns/' }, new Map()));
    const url = `http://127.0.0.1:${port}/realtime/?EIO=4&transport=polling`;
    const open = await (await fetch(url, { signal: AbortSignal.timeout(2000) })).text();
    const session = `${url}&sid=${JSON.parse(open.slice(1)).sid}`;
    await fetch(session, {
      method: 'POST',
      body: '40/ns/,{"token":{"toString":1}}',
      signal: AbortSignal.timeout(2000),
    });
    const reply = await (
      await fetch(session, { signal: AbortSignal.timeout(2000) })
    ).text();
    assert.match(reply, /^44\/ns\/,/);
  });
});

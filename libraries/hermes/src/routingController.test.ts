import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { get, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteReturnDefinition,
} from '@conduitplatform/grpc-sdk';
import { ConduitRoute } from './classes/index.js';
import { ConduitRoutingController } from './index.js';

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

describe('socket global middlewares', () => {
  it('apply to sockets started or restarted after registration', async () => {
    const noop = () => {};
    (ConduitGrpcSdk as any)._Logger = {
      log: noop,
      info: noop,
      warn: noop,
      error: noop,
      winston: { log: noop },
    };
    const router = new ConduitRoutingController(0, 0, '', {
      redisManager: { getClient: fakeRedis },
    } as unknown as ConduitGrpcSdk);
    let runs = 0;
    router.registerMiddleware((_req, _res, next) => {
      runs++;
      next(new Error('refused'));
    }, true);

    async function handshake() {
      const server: Server = (router as any)._socketRouter.httpServer;
      if (!server.listening) await new Promise(r => server.once('listening', r));
      const { port } = server.address() as AddressInfo;
      return new Promise<number>((resolve, reject) => {
        get(
          `http://127.0.0.1:${port}/realtime/?EIO=4&transport=polling`,
          { agent: false },
          res => {
            res.resume();
            resolve(res.statusCode!);
          },
        ).on('error', reject);
      });
    }

    try {
      for (const expectedRuns of [1, 2]) {
        router.initSockets();
        assert.equal(await handshake(), 400);
        assert.equal(runs, expectedRuns);
        router.stopSockets();
      }
    } finally {
      router.stopSockets();
      router.server.close();
    }
  });
});

it('sends requests to the address a module registered from last', async () => {
  const router = new ConduitRoutingController(0, 0, '', {
    bus: { subscribe: () => {} },
    waitForExistence: () => new Promise(() => {}),
  } as unknown as ConduitGrpcSdk);
  router.server.close();
  router.initRest();
  router.initGraphQL();
  const routeAt = (address: string) =>
    new ConduitRoute(
      { path: '/mod/items', action: ConduitRouteActions.GET },
      new ConduitRouteReturnDefinition('Items', 'String'),
      async () => address,
    );
  try {
    for (const address of ['a', 'b']) {
      router.registerConduitRoute(routeAt(address));
      for (const transport of ['_restRouter', '_graphQLRouter']) {
        const route = (router as any)[transport]._registeredRoutes.get('GET-/mod/items');
        assert.equal(await route.executeRequest({}), address);
      }
    }
  } finally {
    router.stopRest();
    router.stopGraphQL();
  }
});

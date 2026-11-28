import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConduitRouter } from './Router.js';

class TestRouter extends ConduitRouter {
  constructor(grpcSdk: unknown) {
    super(grpcSdk as never);
  }
  registerRoute() {}
  protected _refreshRouter() {}
}

function fakeSdk() {
  const state = { created: 0, quit: 0, counts: new Map<string, number>() };
  const sdk = {
    redisManager: {
      getClient: () => {
        state.created++;
        return {
          incr: async (key: string) => {
            const n = (state.counts.get(key) ?? 0) + 1;
            state.counts.set(key, n);
            return n;
          },
          expire: async () => 1,
          quit: async () => {
            state.quit++;
            return 'OK';
          },
        };
      },
    },
  };
  return { sdk, state };
}

const route = {
  action: 'POST',
  path: '/login',
  rateLimit: { maxRequests: 100, resetInterval: 60 },
} as never;

describe('ConduitRouter per-route rate limit', () => {
  it('reuses one Redis connection across requests', async () => {
    const { sdk, state } = fakeSdk();
    const router = new TestRouter(sdk);
    for (let i = 0; i < 25; i++) {
      await router.preHandle(route, { context: {} } as never, '1.2.3.4');
    }
    assert.equal(state.created, 1);
  });

  it('does not connect when the route has no rate limit', async () => {
    const { sdk, state } = fakeSdk();
    const router = new TestRouter(sdk);
    await router.preHandle(
      { action: 'GET', path: '/x' } as never,
      { context: {} } as never,
      '1.2.3.4',
    );
    assert.equal(state.created, 0);
  });

  it('quits the connection on shutDown', async () => {
    const { sdk, state } = fakeSdk();
    const router = new TestRouter(sdk);
    await router.preHandle(route, { context: {} } as never, '1.2.3.4');
    router.shutDown();
    assert.equal(state.quit, 1);
  });
});

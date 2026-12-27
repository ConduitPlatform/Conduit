import assert from 'node:assert/strict';
import { beforeEach, describe, it, mock } from 'node:test';
import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  type ConduitRouteOptions,
  type ConduitRouteParameters,
} from '@conduitplatform/grpc-sdk';
import { ConduitRouter } from './Router.js';
import { RATE_LIMIT_INCR_SCRIPT } from './utils/rateLimit.js';

mock.getter(ConduitGrpcSdk, 'Logger', () => ({ error: () => {} }));

/** Counters and expiries like Redis; a script counts and expires in one step. */
class FakeRedis {
  readonly counters = new Map<string, number>();
  readonly ttls = new Map<string, number>();
  expireFails = false;
  reply?: unknown;

  async incr(key: string) {
    const count = (this.counters.get(key) ?? 0) + 1;
    this.counters.set(key, count);
    return count;
  }

  async expire(key: string, seconds: number) {
    if (this.expireFails) throw new Error('connection lost');
    this.ttls.set(key, seconds);
    return 1;
  }

  async eval(script: string, _keys: number, key: string, seconds: number) {
    assert.equal(script, RATE_LIMIT_INCR_SCRIPT);
    if (this.reply !== undefined) return this.reply;
    const count = await this.incr(key);
    if (count === 1 || !this.ttls.has(key)) this.ttls.set(key, seconds);
    return count;
  }

  disconnect() {}
}

class TestRouter extends ConduitRouter {
  constructor(grpcSdk: ConduitGrpcSdk) {
    super(grpcSdk);
  }

  protected _refreshRouter() {}
}

describe('per-route rate limit', () => {
  const route: ConduitRouteOptions = {
    path: '/login',
    action: ConduitRouteActions.POST,
    rateLimit: { maxRequests: 2, resetInterval: 60 },
  };
  const key = 'limiter:route:POST:/login:1.2.3.4';
  let redis: FakeRedis;
  let router: TestRouter;
  const request = () =>
    router.preHandle(
      route,
      { headers: {}, context: {} } as unknown as ConduitRouteParameters,
      '1.2.3.4',
    );

  beforeEach(() => {
    redis = new FakeRedis();
    router = new TestRouter({
      redisManager: { getClient: () => redis },
    } as unknown as ConduitGrpcSdk);
  });

  it('refuses the requests over the limit', async () => {
    await request();
    await request();
    await assert.rejects(request(), { status: 429, message: 'Too Many Requests' });
    assert.equal(redis.ttls.get(key), 60);
  });

  it('never leaves a counter without an expiry', async () => {
    redis.expireFails = true;
    await request().catch(() => {});
    assert.equal(redis.counters.get(key), 1);
    assert.equal(redis.ttls.get(key), 60);
  });

  it('gives an expiry to a counter that has none', async () => {
    redis.counters.set(key, 5);
    await assert.rejects(request(), { message: 'Too Many Requests' });
    assert.equal(redis.ttls.get(key), 60);
  });

  it('refuses the request when Redis gives no count', async () => {
    redis.reply = null;
    await assert.rejects(request(), {
      status: 429,
      message: 'Rate limit check unavailable',
    });
  });
});

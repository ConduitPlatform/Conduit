import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { ReadinessService } from './ReadinessService.js';
import { ServiceRegistry } from '../service-discovery/ServiceRegistry.js';

function makeService(ping: () => Promise<string>, status = 'ready') {
  const state = { created: 0, disconnected: 0 };
  const events = new EventEmitter();
  const client = Object.assign(events, {
    status,
    ping,
    disconnect: () => {
      state.disconnected++;
    },
  });
  const grpcSdk = {
    redisManager: {
      getClient: () => {
        state.created++;
        return client;
      },
    },
  };
  const service = new ReadinessService(
    grpcSdk as never,
    { initialized: true, isGrpcServing: () => true },
    { redisTimeoutMs: 50 } as never,
  );
  return { service, state, client };
}

const checkRedis = (service: ReadinessService) =>
  (
    service as unknown as { checkRedis(t: number): Promise<{ status: string }> }
  ).checkRedis(50);

describe('ReadinessService redis check', () => {
  it('reuses one connection for every probe and never closes it', async () => {
    const { service, state } = makeService(async () => 'PONG');
    for (let i = 0; i < 3; i++) {
      assert.equal((await checkRedis(service)).status, 'pass');
    }
    assert.deepEqual(state, { created: 1, disconnected: 0 });
  });

  it('fails when the ping fails and keeps using the same connection', async () => {
    let fail = true;
    const { service, state } = makeService(async () => {
      if (fail) throw new Error('down');
      return 'PONG';
    });
    assert.equal((await checkRedis(service)).status, 'fail');
    fail = false;
    assert.equal((await checkRedis(service)).status, 'pass');
    assert.equal(state.created, 1);
  });

  it('fails when the ping times out', async () => {
    const { service } = makeService(() => new Promise(() => undefined));
    assert.equal((await checkRedis(service)).status, 'fail');
  });

  it('fails without pinging while the connection is down, leaving no listener behind', async () => {
    let pings = 0;
    const { service, client } = makeService(async () => {
      pings++;
      return 'PONG';
    }, 'reconnecting');
    for (let i = 0; i < 3; i++) {
      assert.equal((await checkRedis(service)).status, 'fail');
    }
    assert.equal(pings, 0);
    assert.equal(client.listenerCount('ready'), 1); // shared by all probes, not one each
  });

  it('adds one ready listener however many probes run concurrently', async () => {
    const { service, client } = makeService(async () => 'PONG', 'connecting');
    const probes = Array.from({ length: 25 }, () => checkRedis(service));
    assert.equal(client.listenerCount('ready'), 1);
    client.status = 'ready';
    client.emit('ready');
    for (const p of await Promise.all(probes)) assert.equal(p.status, 'pass');
    assert.equal(client.listenerCount('ready'), 0);
  });

  it('replaces a client that has ended', async () => {
    const { service, state, client } = makeService(async () => 'PONG');
    await checkRedis(service);
    client.status = 'end';
    await checkRedis(service);
    assert.equal(state.created, 2);
  });

  it('passes as soon as a connecting client becomes ready within the timeout', async () => {
    const { service, client } = makeService(async () => 'PONG', 'connecting');
    const probe = checkRedis(service);
    client.status = 'ready';
    client.emit('ready');
    assert.equal((await probe).status, 'pass');
    assert.equal(client.listenerCount('ready'), 0);
  });
});

describe('ReadinessService during shutdown', () => {
  it('fails the HTTP readiness probe once shutdown began, like gRPC readiness', async () => {
    let shuttingDown = false;
    ServiceRegistry.getInstance({} as never);
    const service = new ReadinessService(
      { redisManager: {} } as never,
      {
        initialized: true,
        isGrpcServing: () => true,
        isShuttingDown: () => shuttingDown,
      },
      {
        requiredModules: [],
        checkRedis: false,
        strict: false,
        probeModulesActive: false,
        totalTimeoutMs: 100,
        redisTimeoutMs: 50,
        moduleTimeoutMs: 50,
      },
    );
    assert.equal((await service.evaluate()).status, 'ready');
    shuttingDown = true;
    const report = await service.evaluate();
    assert.equal(report.status, 'not_ready');
    assert.ok(report.checks.some(c => c.name === 'core.shutdown' && c.status === 'fail'));
  });
});

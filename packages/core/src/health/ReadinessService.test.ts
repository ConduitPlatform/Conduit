import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ReadinessService } from './ReadinessService.js';
import { ServiceRegistry } from '../service-discovery/ServiceRegistry.js';

function makeService(ping: () => Promise<string>) {
  const state = { created: 0, disconnected: 0 };
  const grpcSdk = {
    redisManager: {
      getClient: () => {
        state.created++;
        return {
          ping,
          disconnect: () => {
            state.disconnected++;
          },
        };
      },
    },
  };
  const service = new ReadinessService(
    grpcSdk as never,
    { initialized: true, isGrpcServing: () => true },
    { redisTimeoutMs: 50 } as never,
  );
  return { service, state };
}

const checkRedis = (service: ReadinessService) =>
  (
    service as unknown as { checkRedis(t: number): Promise<{ status: string }> }
  ).checkRedis(50);

describe('ReadinessService redis check', () => {
  it('closes its connection after a successful ping', async () => {
    const { service, state } = makeService(async () => 'PONG');
    assert.equal((await checkRedis(service)).status, 'pass');
    assert.deepEqual(state, { created: 1, disconnected: 1 });
  });

  it('closes its connection when the ping fails', async () => {
    const { service, state } = makeService(async () => {
      throw new Error('down');
    });
    assert.equal((await checkRedis(service)).status, 'fail');
    assert.deepEqual(state, { created: 1, disconnected: 1 });
  });

  it('closes its connection when the ping times out', async () => {
    const { service, state } = makeService(() => new Promise(() => undefined));
    assert.equal((await checkRedis(service)).status, 'fail');
    assert.deepEqual(state, { created: 1, disconnected: 1 });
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

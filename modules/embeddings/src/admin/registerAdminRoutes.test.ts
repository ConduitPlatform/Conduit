import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Admin } from '@conduitplatform/grpc-sdk';
import { RoutingManager } from '@conduitplatform/module-tools';
import { AdminHandlers } from './index.js';

const previousAdminController = RoutingManager.AdminController;

afterEach(() => {
  RoutingManager.AdminController = previousAdminController;
});

function capturingAdmin(register: (paths: unknown, url?: string) => Promise<unknown>) {
  const router: { register: typeof register } = Object.create(Admin.prototype);
  router.register = register;
  return router;
}

describe('embeddings admin route registration', () => {
  it('does not register from the constructor', () => {
    let calls = 0;
    const router = capturingAdmin(async () => {
      calls += 1;
    });
    RoutingManager.AdminController = {
      setRoutes() {},
    } as unknown as typeof RoutingManager.AdminController;
    new AdminHandlers({} as never, { admin: router } as never, {} as never);
    assert.equal(calls, 0);
  });

  it('publishes routes at SERVICE_URL and keeps a core rejection from escaping', async () => {
    const urls: Array<string | undefined> = [];
    let calls = 0;
    const router = capturingAdmin(async (_paths, url) => {
      calls += 1;
      urls.push(url);
      if (calls === 1) {
        throw new Error('Error when registering routes');
      }
    });
    RoutingManager.AdminController = {
      setRoutes() {},
    } as unknown as typeof RoutingManager.AdminController;
    const logged: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args.map(arg => String(arg)).join(' '));
    };
    try {
      const handlers = new AdminHandlers(
        {} as never,
        { admin: router } as never,
        {} as never,
      );
      await handlers.registerAdminRoutes('embeddings:55165', {
        maxAttempts: 2,
        initialDelayMs: 5,
        sleep: async () => undefined,
      });
    } finally {
      console.error = originalError;
    }
    assert.equal(calls, 2);
    assert.deepEqual(urls, ['embeddings:55165', 'embeddings:55165']);
    assert.ok(logged.some(line => /attempt 1 of 2/.test(line)));
  });
});

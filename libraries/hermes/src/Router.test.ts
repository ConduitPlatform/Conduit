import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ConduitGrpcSdk, ConduitRouteParameters } from '@conduitplatform/grpc-sdk';
import { ConduitRouter } from './Router.js';
import { ConduitMiddleware } from './interfaces/index.js';

class TestRouter extends ConduitRouter {
  constructor() {
    super({} as ConduitGrpcSdk);
  }
  protected _refreshRouter() {}
}

for (const chain of [
  ['failing', 'missing'],
  ['missing', 'alsoMissing'],
]) {
  it(`handles every rejection of a middleware chain that fails twice: ${chain}`, async () => {
    const router = new TestRouter();
    const failing = new ConduitMiddleware({ path: '/' }, 'failing', async () => {
      throw 'denied';
    });
    router.registerMiddleware(failing, 'mod:1');
    const unhandled: unknown[] = [];
    const track = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', track);
    try {
      // the first failure answers, as in a chain without unregistered middlewares
      const params = { context: {} } as ConduitRouteParameters;
      const err = await router.checkMiddlewares(params, chain).catch(e => e);
      assert.equal(err, chain[0] === 'failing' ? 'denied' : 'Middleware does not exist');
      await new Promise(resolve => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', track);
    }
    assert.deepEqual(unhandled, []);
  });
}

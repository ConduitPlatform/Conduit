import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ConfigController } from '@conduitplatform/module-tools';
import Authentication from './Authentication.js';
import { User as UserAuthz } from './authz/index.js';

it('defines the user resource again when authorization could not be reached', async () => {
  let reachable = false;
  const defined: unknown[] = [];
  const registered: [string, () => Promise<void>, unknown][] = [];
  let refreshed = 0;
  const stop = new Error('the rest of the start plays no part here');
  const module = Object.assign(Object.create(Authentication.prototype), {
    _grpcSdk: {
      waitForExistence: async () => true,
      onceModuleUp: (...args: (typeof registered)[number]) => registered.push(args),
      authorization: {
        defineResource: async (resource: unknown) => {
          if (!reachable) throw new Error('Name resolution failed');
          defined.push(resource);
        },
      },
      get database() {
        throw stop;
      },
    },
    refreshAppRoutes: () => refreshed++,
  });
  ConfigController.getInstance().config = { active: true };
  await assert.rejects(module.onServerStart(), stop);

  const [[name, define, options]] = registered;
  assert.equal(name, 'authorization');
  assert.deepEqual(options, { retry: true });
  await assert.rejects(define());
  reachable = true;
  await define();
  assert.deepEqual(defined, [UserAuthz]);
  // the routes of teams were left out when their definition failed
  assert.equal(refreshed, 1);
});

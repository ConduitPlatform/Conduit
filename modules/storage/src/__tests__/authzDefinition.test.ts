import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ConfigController } from '@conduitplatform/module-tools';
import Storage from '../Storage.js';

it('defines its resources again when authorization could not be reached', async t => {
  const original = ConfigController.getInstance().config;
  t.after(() => (ConfigController.getInstance().config = original));
  ConfigController.getInstance().config = {
    active: true,
    authorization: { enabled: true },
  };
  const done = new Error('registered');
  const module = Object.assign(Object.create(Storage.prototype), {
    registerDeclaredPeerWatches: () => {},
    _grpcSdk: {
      oncePeerUp: (peer: string, _define: unknown, options: unknown) => {
        assert.equal(peer, 'authorization');
        assert.deepEqual(options, { retry: true });
        throw done;
      },
    },
  });
  await assert.rejects(module.onConfig(), done);
});

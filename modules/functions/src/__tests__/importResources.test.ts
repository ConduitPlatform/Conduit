import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import Functions from '../Functions.js';
import { FunctionController } from '../controllers/function.controller.js';

describe('function import', () => {
  it('registers the functions again on every replica', async () => {
    const published: string[] = [];
    let refreshed = 0;
    const controller = Object.assign(Object.create(FunctionController.prototype), {
      grpcSdk: { bus: { publish: (channel: string) => published.push(channel) } },
      refreshRoutes: async () => void refreshed++,
    });
    const database = {
      findOne: async () => null,
      create: async (_: string, doc: object) => doc,
    };

    const result = await (Functions.prototype as any).importResources.call(
      { database, functionsController: controller },
      { functions: [{ name: 'hello' }] },
    );

    assert.equal(result.functions.created, 1);
    assert.deepEqual(published, ['functions']);
    assert.equal(refreshed, 1);
  });
});

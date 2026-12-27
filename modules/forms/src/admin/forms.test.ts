import { afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Forms } from '../models/index.js';
import { AdminHandlers } from './index.js';

const request = {
  params: { formId: 'f1', name: 'contact', fields: { name: 'String' }, enabled: true },
};

/** Calls an admin route; the database needs a while to store and may fail. */
async function call(route: 'createForm' | 'updateForm', error?: Error) {
  const steps: string[] = [];
  const store = async () => {
    await new Promise(resolve => setTimeout(resolve, 5));
    if (error) throw error;
    steps.push('stored');
  };
  mock.method(Forms, 'getInstance', () => ({
    findOne: async () => null,
    create: store,
    findByIdAndUpdate: store,
  }));
  const handlers = Object.assign(Object.create(AdminHandlers.prototype), {
    formsController: { refreshRoutes: () => steps.push('refreshed') },
  });
  return { answer: await handlers[route]({ request }), steps };
}

for (const route of ['createForm', 'updateForm'] as const) {
  describe(route, () => {
    afterEach(() => mock.restoreAll());

    it('reads the forms for the routes after the form is stored', async () => {
      const { answer, steps } = await call(route);
      assert.equal(answer, 'Ok');
      assert.deepEqual(steps, ['stored', 'refreshed']);
    });

    it('answers with an error if the form cannot be stored', async () => {
      await assert.rejects(call(route, new Error('no space')), /no space/);
    });
  });
}

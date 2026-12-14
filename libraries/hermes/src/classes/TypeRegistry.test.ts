import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import { TypeRegistry } from './TypeRegistry.js';

// TypeRegistry is a process singleton: one scenario per file run, driven by mocked timers
// (the refresher's debounce and the periodic trigger) and a fake SDK.
process.env.SCHEMA_TYPES_REFRESH_INTERVAL_MS = '60000';

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const schema = (hash: string) => ({
  name: 'Users',
  fields: { name: { type: 'String' } },
  fieldHash: hash,
});

describe('TypeRegistry schema refresh triggers', () => {
  it('refreshes on database:schemas:ready and periodically, quietly when unchanged', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const busHandlers = new Map<string, (msg: string) => void>();
    let getSchemasCalls = 0;
    let current = [schema('h1')];
    let failFirst = true;
    const sdk: any = {
      bus: { subscribe: (name: string, cb: any) => busHandlers.set(name, cb) },
      waitForExistence: async () => {},
      watchPeer: () => {},
      database: {
        getSchemas: async () => {
          getSchemasCalls++;
          if (failFirst) {
            failFirst = false;
            throw new Error('first load failed');
          }
          return JSON.parse(JSON.stringify(current));
        },
      },
    };
    const updates: string[] = [];
    const registry = TypeRegistry.getInstance(sdk, {
      name: 'test',
      updateHandler: name => updates.push(name),
    });
    registry.getType('Users'); // requested: transports hear about changes
    await flush();
    assert.equal(getSchemasCalls, 1, 'initial load');

    // c) the failed initial load is retried through the refresher
    mock.timers.tick(2000);
    await flush();
    assert.equal(getSchemasCalls, 2, 'retried after the failed first load');
    assert.deepEqual(updates, ['Users'], 'first successful fetch is a change');

    // nothing changed: ready event and periodic tick fetch, but rebuild nothing
    busHandlers.get('database:schemas:ready')!('');
    mock.timers.tick(2000);
    await flush();
    assert.equal(getSchemasCalls, 3, 'bus event refreshes');
    mock.timers.tick(60000);
    mock.timers.tick(2000);
    await flush();
    assert.equal(getSchemasCalls, 4, 'periodic tick refreshes');
    assert.deepEqual(updates, ['Users'], 'unchanged hash: no transport update');

    // a rolling update changed the schema: the ready event picks it up
    current = [schema('h2')];
    busHandlers.get('database:schemas:ready')!('');
    mock.timers.tick(2000);
    await flush();
    assert.deepEqual(updates, ['Users', 'Users']);

    // or the periodic refresh does when the event was lost
    current = [schema('h3')];
    mock.timers.tick(60000);
    mock.timers.tick(2000);
    await flush();
    assert.deepEqual(updates, ['Users', 'Users', 'Users']);
    mock.timers.reset();
  });
});

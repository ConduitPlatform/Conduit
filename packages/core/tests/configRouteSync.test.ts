import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeConfigSchema,
  planConfigRouteSync,
} from '../src/utils/configRouteSync.ts';

const schema = { active: { format: 'Boolean', default: true } };

test('registers a schema the core has not registered', () => {
  const plan = planConfigRouteSync(
    { modules: [{ name: 'storage', configSchema: schema }] },
    new Map(),
  );
  assert.deepEqual(plan, [{ name: 'storage', schema }]);
});

test('nothing to do when the registered schema matches the stored one', () => {
  const registered = new Map([['storage', normalizeConfigSchema(schema)]]);
  assert.deepEqual(
    planConfigRouteSync(
      { modules: [{ name: 'storage', configSchema: schema }] },
      registered,
    ),
    [],
  );
});

test('a live schema with functions matches its stored JSON form once normalized', () => {
  const live = { a: { format: () => true, default: 1 } };
  const registered = new Map([['m', normalizeConfigSchema(live)]]);
  assert.deepEqual(
    planConfigRouteSync(
      { modules: [{ name: 'm', configSchema: JSON.parse(JSON.stringify(live)) }] },
      registered,
    ),
    [],
  );
});

test('a changed schema is registered again', () => {
  const registered = new Map([['storage', normalizeConfigSchema(schema)]]);
  const changed = { ...schema, extra: { format: 'String', default: '' } };
  assert.deepEqual(
    planConfigRouteSync(
      { modules: [{ name: 'storage', configSchema: changed }] },
      registered,
    ),
    [{ name: 'storage', schema: changed }],
  );
});

test('entries without a usable schema or name are skipped; bad state is tolerated', () => {
  const state = {
    modules: [
      { name: 'a' },
      { name: 'b', configSchema: null },
      { name: 'c', configSchema: 'x' },
      { configSchema: schema },
      null,
      { name: 'd', configSchema: schema },
    ],
  };
  assert.deepEqual(planConfigRouteSync(state, new Map()), [{ name: 'd', schema }]);
  assert.deepEqual(planConfigRouteSync(undefined, new Map()), []);
  assert.deepEqual(planConfigRouteSync({ modules: 'nope' }, new Map()), []);
});

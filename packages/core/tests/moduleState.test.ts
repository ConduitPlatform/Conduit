import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import './resolveTsSources.ts';

const { upsertModuleInState, removeModuleFromState } =
  await import('../src/utils/moduleState.ts');

describe('upsertModuleInState', () => {
  it('creates the module list in an empty state', () => {
    assert.deepEqual(upsertModuleInState(undefined, { name: 'chat', url: 'a:1' }), {
      modules: [{ name: 'chat', url: 'a:1' }],
    });
    assert.deepEqual(upsertModuleInState({}, { name: 'chat', url: 'a:1' }), {
      modules: [{ name: 'chat', url: 'a:1' }],
    });
  });

  it('keeps the config schema of the same module when its address changes', () => {
    const state = upsertModuleInState(
      { modules: [{ name: 'chat', url: 'old:1', configSchema: 'schema-chat' }] },
      { name: 'chat', url: 'new:1' },
    );
    assert.deepEqual(state.modules, [
      { name: 'chat', url: 'new:1', configSchema: 'schema-chat' },
    ]);
  });

  it('does not inherit the schema of another module that used the address', () => {
    const state = upsertModuleInState(
      {
        modules: [
          { name: 'sms', url: 'shared:1', configSchema: 'schema-sms' },
          { name: 'chat', url: 'chat:1' },
        ],
      },
      { name: 'email', url: 'shared:1' },
    );
    const email = state.modules!.find(m => m.name === 'email');
    assert.deepEqual(email, { name: 'email', url: 'shared:1' });
    assert.equal(state.modules!.length, 3);
  });

  it('stores extra fields such as the config schema, also for a new entry', () => {
    const state = upsertModuleInState(
      { modules: [] },
      { name: 'chat', url: 'a:1', configSchema: 'schema' },
    );
    assert.deepEqual(state.modules, [
      { name: 'chat', url: 'a:1', configSchema: 'schema' },
    ]);
  });

  it('preserves unrelated state', () => {
    const state = upsertModuleInState(
      { routes: [1], modules: [] },
      { name: 'a', url: 'b' },
    );
    assert.deepEqual(state.routes, [1]);
  });
});

describe('removeModuleFromState', () => {
  it('removes only the named module', () => {
    const state = removeModuleFromState(
      {
        routes: [1],
        modules: [
          { name: 'a', url: '1' },
          { name: 'b', url: '2' },
        ],
      },
      'a',
    );
    assert.deepEqual(state, { routes: [1], modules: [{ name: 'b', url: '2' }] });
  });

  it('tolerates a missing state or module list', () => {
    assert.deepEqual(removeModuleFromState(undefined, 'a'), {});
    assert.deepEqual(removeModuleFromState({ routes: [] }, 'a'), { routes: [] });
  });
});

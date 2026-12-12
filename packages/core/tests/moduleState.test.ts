import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import './resolveTsSources.ts';

const { upsertModuleInState, removeModuleFromState, upsertModuleSchemaInState } =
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

describe('upsertModuleSchemaInState', () => {
  const entry = { name: 'chat', fallbackUrl: 'fallback:1', configSchema: 'mine' };

  it('adds the schema, taking the url from the entry or the registry', () => {
    assert.deepEqual(
      upsertModuleSchemaInState({ modules: [{ name: 'chat', url: 'a:1' }] }, entry)
        .modules,
      [{ name: 'chat', url: 'a:1', configSchema: 'mine' }],
    );
    assert.deepEqual(upsertModuleSchemaInState({}, entry).modules, [
      { name: 'chat', url: 'fallback:1', configSchema: 'mine' },
    ]);
    assert.throws(() =>
      upsertModuleSchemaInState({}, { name: 'chat', configSchema: 'mine' }),
    );
  });

  it('replaces an existing schema unless onlyIfMissing', () => {
    const state = () => ({
      modules: [{ name: 'chat', url: 'a:1', configSchema: 'theirs' }],
    });
    assert.equal(
      upsertModuleSchemaInState(state(), entry).modules![0].configSchema,
      'mine',
    );
    assert.equal(
      upsertModuleSchemaInState(state(), { ...entry, onlyIfMissing: true }).modules![0]
        .configSchema,
      'theirs',
    );
  });

  it('a repair from a stale snapshot does not overwrite a schema written meanwhile', async () => {
    // a state store with a lock: the modifier sees the state as it is when it runs
    let stored: any = { modules: [{ name: 'chat', url: 'a:1' }] };
    const modify = async (fn: (s: any) => any) => {
      stored = fn(structuredClone(stored));
    };
    const snapshot = structuredClone(stored); // the repair decides from this: no schema
    assert.equal(snapshot.modules[0].configSchema, undefined);
    // another replica writes a newer schema before the repair's modifier runs
    stored = { modules: [{ name: 'chat', url: 'a:1', configSchema: 'newer' }] };
    await modify(s =>
      upsertModuleSchemaInState(s, {
        name: 'chat',
        configSchema: 'stale-local',
        onlyIfMissing: true,
      }),
    );
    assert.equal(stored.modules[0].configSchema, 'newer');
  });
});

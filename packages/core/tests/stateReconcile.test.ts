import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import './resolveTsSources.ts';

const { reconcileActions, applySyncWrites } =
  await import('../src/utils/stateReconcile.ts');

const none = new Set<string>();
const reg = (name: string, address: string, serving: boolean) => ({
  name,
  address,
  serving,
});

describe('reconcileActions', () => {
  it('does nothing when both agree', () => {
    assert.deepEqual(
      reconcileActions({
        registry: [reg('a', 'a:1', true), reg('b', 'b:1', false)],
        redis: [
          { name: 'a', url: 'a:1' },
          { name: 'b', url: 'b:1' },
        ],
        recentlyReported: new Set(['a']),
      }),
      [],
    );
  });

  it('adopts what only Redis has', () => {
    assert.deepEqual(
      reconcileActions({
        registry: [],
        redis: [{ name: 'a', url: 'a:1' }],
        recentlyReported: none,
      }),
      [{ type: 'adopt', name: 'a', url: 'a:1' }],
    );
  });

  it('re-writes a serving module Redis lacks', () => {
    assert.deepEqual(
      reconcileActions({
        registry: [reg('a', 'a:1', true)],
        redis: [],
        recentlyReported: none,
      }),
      [{ type: 'write', name: 'a', url: 'a:1' }],
    );
  });

  it('does not re-write a not serving module Redis lacks (another core may have pruned it)', () => {
    assert.deepEqual(
      reconcileActions({
        registry: [reg('a', 'a:1', false)],
        redis: [],
        recentlyReported: new Set(['a']),
      }),
      [],
    );
  });

  it('the registry address wins when registered since the last sync, and Redis is repaired', () => {
    assert.deepEqual(
      reconcileActions({
        registry: [reg('a', 'new:1', true)],
        redis: [{ name: 'a', url: 'old:1' }],
        recentlyReported: new Set(['a']),
      }),
      [{ type: 'write-address', name: 'a', url: 'new:1', previousUrl: 'old:1' }],
    );
  });

  it('the registry wins for a module that is serving here, even if not reported lately', () => {
    assert.deepEqual(
      reconcileActions({
        registry: [reg('a', 'here:1', true)],
        redis: [{ name: 'a', url: 'other:1' }],
        recentlyReported: new Set(['other']),
      }),
      [{ type: 'write-address', name: 'a', url: 'here:1', previousUrl: 'other:1' }],
    );
  });

  it('Redis address wins when nothing was registered recently and the module is not serving here', () => {
    assert.deepEqual(
      reconcileActions({
        registry: [reg('a', 'old:1', false)],
        redis: [{ name: 'a', url: 'new:1' }],
        recentlyReported: new Set(['other']),
      }),
      [{ type: 'adopt-address', name: 'a', url: 'new:1' }],
    );
  });

  it('ignores malformed Redis entries and uses the last duplicate', () => {
    assert.deepEqual(
      reconcileActions({
        registry: [],
        redis: [
          { name: '', url: 'x' },
          { name: 'a', url: '' },
          { name: 'a', url: 'first:1' },
          { name: 'a', url: 'last:1' },
          null as never,
          { name: 3 as never, url: 'x' },
        ],
        recentlyReported: none,
      }),
      [{ type: 'adopt', name: 'a', url: 'last:1' }],
    );
  });

  it('mixes actions for several modules', () => {
    const actions = reconcileActions({
      registry: [reg('s', 's:1', true), reg('d', 'd:1', false), reg('m', 'm:2', false)],
      redis: [
        { name: 'm', url: 'm:1' },
        { name: 'r', url: 'r:1' },
      ],
      recentlyReported: none,
    });
    assert.deepEqual(actions, [
      { type: 'write', name: 's', url: 's:1' },
      { type: 'adopt-address', name: 'm', url: 'm:1' },
      { type: 'adopt', name: 'r', url: 'r:1' },
    ]);
  });
});

describe('applySyncWrites', () => {
  it('adds an absent module to an empty state', () => {
    assert.deepEqual(
      applySyncWrites(undefined, [{ type: 'write', name: 'a', url: 'a:1' }]).modules,
      [{ name: 'a', url: 'a:1' }],
    );
  });

  it('a write does not overwrite an entry registered meanwhile', () => {
    const state = applySyncWrites({ modules: [{ name: 'a', url: 'newer:1' }] }, [
      { type: 'write', name: 'a', url: 'a:1' },
    ]);
    assert.deepEqual(state.modules, [{ name: 'a', url: 'newer:1' }]);
  });

  it('write-address replaces the url it read and keeps stored fields', () => {
    const state = applySyncWrites(
      { routes: [1], modules: [{ name: 'a', url: 'old:1', configSchema: 's' }] },
      [{ type: 'write-address', name: 'a', url: 'new:1', previousUrl: 'old:1' }],
    );
    assert.deepEqual(state, {
      routes: [1],
      modules: [{ name: 'a', url: 'new:1', configSchema: 's' }],
    });
  });

  it('write-address skips an entry another core or registration changed since the read', () => {
    const state = applySyncWrites({ modules: [{ name: 'a', url: 'third:1' }] }, [
      { type: 'write-address', name: 'a', url: 'new:1', previousUrl: 'old:1' },
    ]);
    assert.deepEqual(state.modules, [{ name: 'a', url: 'third:1' }]);
  });

  it('ignores adopt actions', () => {
    const state = applySyncWrites({ modules: [] }, [
      { type: 'adopt', name: 'a', url: 'a:1' },
    ]);
    assert.deepEqual(state.modules, []);
  });
});

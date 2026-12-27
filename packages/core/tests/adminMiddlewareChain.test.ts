import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyStoredChain,
  changedStoredKeys,
  effectiveChain,
  indexStoredChains,
  indexStoredMiddleware,
  patchedRoute,
  planRegistration,
  reappliedChain,
  reconstructBase,
  sameStoredChain,
  splitOwnRemovals,
  type StoredChain,
  type StoredMiddleware,
  withStoredPatch,
} from '../src/admin/middlewarePatch.ts';

const P = '/x';
const row = (
  middleware: string,
  position: number,
  owner = 'router:1',
): StoredMiddleware => ({
  path: P,
  action: 'GET',
  middleware,
  position,
  owner,
});
const chainOf = (base: string[], removed: string[], order: string[]): StoredChain => ({
  path: P,
  action: 'GET',
  base,
  removed,
  order,
});
const patch = (
  current: string[],
  patched: string[],
  injected: string[],
  removed: string[],
  rows?: StoredMiddleware[],
  chain?: StoredChain,
) =>
  patchedRoute({
    path: P,
    action: 'GET',
    current,
    patched,
    injected,
    removed,
    rows,
    chain,
  });

describe('effectiveChain', () => {
  it('is applyStoredChain without a record', () => {
    const rows = [row('m', 1)];
    assert.deepEqual(
      effectiveChain(['a', 'b'], rows, undefined),
      applyStoredChain(['a', 'b'], rows),
    );
    assert.deepEqual(effectiveChain(['a', 'b'], undefined, undefined), ['a', 'b']);
  });

  it('drops a removed base middleware', () => {
    assert.deepEqual(
      effectiveChain(['a', 'b', 'c'], [], chainOf(['a', 'b', 'c'], ['b'], ['a', 'c'])),
      ['a', 'c'],
    );
  });

  it('follows a stored reorder', () => {
    assert.deepEqual(
      effectiveChain(['a', 'b', 'c'], [], chainOf(['a', 'b', 'c'], [], ['c', 'a', 'b'])),
      ['c', 'a', 'b'],
    );
  });

  it('combines a removal with an injection, wherever the injection sits', () => {
    const rows = [row('m', 1)];
    const record = chainOf(['a', 'b', 'c'], ['a'], ['c', 'm', 'b']);
    assert.deepEqual(effectiveChain(['a', 'b', 'c'], rows, record), ['c', 'm', 'b']);
  });

  it('keeps a base middleware a later release added, after its predecessor', () => {
    const record = chainOf(['a', 'b'], ['a'], ['b']);
    assert.deepEqual(effectiveChain(['a', 'n', 'b'], [], record), ['n', 'b']);
    const reordered = chainOf(['a', 'b', 'c'], [], ['c', 'b', 'a']);
    // n follows b in the module's chain, so it follows b in the stored order
    assert.deepEqual(effectiveChain(['a', 'b', 'n', 'c'], [], reordered), [
      'c',
      'b',
      'n',
      'a',
    ]);
    // a new first middleware stays first
    assert.deepEqual(effectiveChain(['n', 'a', 'b', 'c'], [], reordered), [
      'n',
      'c',
      'b',
      'a',
    ]);
  });

  it('never drops a new base middleware, several in a row keep their order', () => {
    const record = chainOf(['a'], ['a'], []);
    // empty order: removals only
    assert.deepEqual(effectiveChain(['a', 'n1', 'n2'], [], record), ['n1', 'n2']);
    const ordered = chainOf(['a', 'b'], [], ['b', 'a']);
    assert.deepEqual(effectiveChain(['a', 'b', 'n1', 'n2'], [], ordered), [
      'b',
      'n1',
      'n2',
      'a',
    ]);
  });

  it('ignores a removed name the module no longer declares, and unknown ordered names', () => {
    const record = chainOf(['a', 'gone', 'b'], ['gone'], ['b', 'ghost', 'a']);
    assert.deepEqual(effectiveChain(['a', 'b'], [], record), ['b', 'a']);
  });

  it('splices a row the order does not know at its stored position', () => {
    const record = chainOf(['a', 'b'], [], ['b', 'a']);
    assert.deepEqual(effectiveChain(['a', 'b'], [row('late', 1)], record), [
      'b',
      'late',
      'a',
    ]);
  });

  it('is idempotent', () => {
    const rows = [row('m', 1)];
    const record = chainOf(['a', 'b', 'c'], ['a'], ['c', 'm', 'b']);
    const once = effectiveChain(['a', 'b', 'c'], rows, record);
    assert.deepEqual(effectiveChain(once, rows, record), once);
  });
});

describe('reconstructBase', () => {
  it('puts removed names back where the record had them and takes injected ones out', () => {
    const record = chainOf(['a', 'b', 'c'], ['b'], ['a', 'm', 'c']);
    assert.deepEqual(reconstructBase(['a', 'm', 'c'], ['m'], record), ['a', 'b', 'c']);
    assert.deepEqual(
      reconstructBase(['b', 'c'], [], chainOf(['a', 'b', 'c'], ['a'], [])),
      ['a', 'b', 'c'],
    );
  });

  it('does not duplicate a removed name that is present', () => {
    assert.deepEqual(reconstructBase(['a', 'b'], [], chainOf(['a', 'b'], ['b'], [])), [
      'a',
      'b',
    ]);
  });
});

describe('patchedRoute', () => {
  it('stores a removal of a base middleware', () => {
    const result = patch(['a', 'b', 'c'], ['a', 'c'], [], ['b']);
    assert.deepEqual(result.rows, []);
    assert.deepEqual(result.chain, chainOf(['a', 'b', 'c'], ['b'], ['a', 'c']));
  });

  it('stores a reorder', () => {
    const result = patch(['a', 'b', 'c'], ['c', 'a', 'b'], [], []);
    assert.deepEqual(result.chain, chainOf(['a', 'b', 'c'], [], ['c', 'a', 'b']));
  });

  it('stores no record for an injection alone (the rows carry it)', () => {
    const result = patch(['a', 'b'], ['a', 'm', 'b'], ['m'], []);
    assert.equal(result.chain, null);
    assert.deepEqual(
      result.rows.map(r => [r.middleware, r.position]),
      [['m', 1]],
    );
    assert.deepEqual(result.injectedRows, ['m']);
  });

  it('stores removal plus injection', () => {
    const result = patch(['a', 'b', 'c'], ['m', 'a', 'c'], ['m'], ['b']);
    assert.deepEqual(result.chain, chainOf(['a', 'b', 'c'], ['b'], ['m', 'a', 'c']));
    assert.deepEqual(
      result.rows.map(r => r.middleware),
      ['m'],
    );
  });

  it('builds on an earlier record: the removed name is not lost, the base is rebuilt', () => {
    const first = patch(['a', 'b', 'c'], ['a', 'c'], [], ['b']);
    const second = patch(['a', 'c'], ['c', 'a'], [], [], first.rows, first.chain!);
    assert.deepEqual(second.chain, chainOf(['a', 'b', 'c'], ['b'], ['c', 'a']));
  });

  it('deletes the record when the original chain is restored', () => {
    const first = patch(['a', 'b', 'c'], ['c', 'a'], [], ['b']);
    // the caller puts b back where it was: the record goes, and b gets a row of its own
    // (harmless while the module declares b, and what keeps b if the module drops it)
    const back = patch(['c', 'a'], ['a', 'b', 'c'], ['b'], [], first.rows, first.chain!);
    assert.equal(back.chain, null);
    assert.deepEqual(
      back.rows.map(r => [r.middleware, r.position]),
      [['b', 1]],
    );
    assert.deepEqual(back.injectedRows, ['b']);
  });

  it('deletes the record when a reorder is undone', () => {
    const first = patch(['a', 'b'], ['b', 'a'], [], []);
    const back = patch(['b', 'a'], ['a', 'b'], [], [], first.rows, first.chain!);
    assert.equal(back.chain, null);
  });

  it('keeps the rows consistent when an injected middleware is removed', () => {
    const first = patch(['a', 'b'], ['a', 'm', 'b'], ['m'], []);
    const gone = patch(['a', 'm', 'b'], ['a', 'b'], [], ['m'], first.rows, undefined);
    assert.deepEqual(gone.rows, []);
    assert.equal(gone.chain, null);
  });

  it('forgets a removed name the module no longer declares', () => {
    const first = patch(['a', 'b', 'c'], ['a', 'c'], [], ['b']);
    // a later release dropped b and reordered; the record is the one stored, unedited
    const next = patchedRoute({
      path: P,
      action: 'GET',
      current: ['c', 'a'],
      patched: ['c', 'a'],
      injected: [],
      removed: [],
      rows: first.rows,
      chain: first.chain!,
      declared: ['c', 'a'],
    });
    // what is left is a record without the dropped name, and the base it is gone from
    assert.deepEqual(next.chain?.removed, []);
    assert.deepEqual(next.chain?.base, ['c', 'a']);
  });

  it('keeps a removal of a name the registered chain still declares', () => {
    const first = patch(['a', 'b', 'c'], ['a', 'c'], [], ['b']);
    const next = patchedRoute({
      path: P,
      action: 'GET',
      current: ['c', 'a'],
      patched: ['c', 'a'],
      injected: [],
      removed: [],
      rows: first.rows,
      chain: first.chain!,
      declared: ['a', 'b', 'c'],
    });
    assert.deepEqual(next.chain?.removed, ['b']);
  });

  it('writes a row for a re-injected name the module stopped declaring', () => {
    const first = patch(['a', 'b'], ['a'], [], ['b']);
    // release 2 no longer declares b; an admin injects b
    const second = patchedRoute({
      path: P,
      action: 'GET',
      current: ['a'],
      patched: ['b', 'a'],
      injected: ['b'],
      removed: [],
      rows: first.rows,
      chain: first.chain!,
      declared: ['a'],
      owner: 'router:1',
    });
    assert.deepEqual(second.injectedRows, ['b']);
    // b is no longer removed; the record only follows the module's new base
    assert.deepEqual(second.chain?.removed, []);
    assert.deepEqual(second.chain?.base, ['a']);
    // replayed from the registered chain, with the rows as stored, b is served
    assert.deepEqual(effectiveChain(['a'], second.rows, second.chain!), ['b', 'a']);
    assert.deepEqual(effectiveChain(['a'], second.rows, undefined), ['b', 'a']);
  });
});

describe('record replay: re-registration and refresh', () => {
  const recordOf = (chain: StoredChain) => indexStoredChains([chain]);

  it('a re-registered route is served with the removal and order', () => {
    const chains = recordOf(chainOf(['a', 'b', 'c'], ['b'], ['c', 'a']));
    const routes = [
      { options: { path: P, action: 'GET', middlewares: ['a', 'b', 'c'] } },
    ];
    const [patched] = withStoredPatch(routes, indexStoredMiddleware([]), { chains });
    assert.deepEqual(patched.options.middlewares, ['c', 'a']);
  });

  it('a replay of the module definitions over a patched route is unchanged', () => {
    const chains = recordOf(chainOf(['a', 'b', 'c'], ['b'], ['c', 'a']));
    const incoming = [
      { options: { path: P, action: 'GET', middlewares: ['a', 'b', 'c'] } },
    ];
    const held = [{ options: { path: P, action: 'GET', middlewares: ['c', 'a'] } }];
    const plan = planRegistration(held, incoming, indexStoredMiddleware([]), { chains });
    assert.equal(plan.changed, false);
  });

  it('does not touch routes without rows or record', () => {
    const routes = [{ options: { path: P, action: 'GET', middlewares: ['a'] } }];
    const out = withStoredPatch(routes, indexStoredMiddleware([]), {
      chains: indexStoredChains([]),
    });
    assert.equal(out[0], routes[0]);
  });

  it('reapply: a new record is applied, a removed one is reverted', () => {
    const record = chainOf(['a', 'b', 'c'], ['b'], ['c', 'a']);
    assert.deepEqual(reappliedChain(['a', 'b', 'c'], [], [], { next: record }), [
      'c',
      'a',
    ]);
    assert.deepEqual(reappliedChain(['c', 'a'], [], [], { previous: record }), [
      'a',
      'b',
      'c',
    ]);
  });

  it('reapply: a changed record moves from one patch to the next', () => {
    const previous = chainOf(['a', 'b', 'c'], ['b'], ['c', 'a']);
    const next = chainOf(['a', 'b', 'c'], ['a'], ['b', 'm', 'c']);
    assert.deepEqual(reappliedChain(['c', 'a'], [], [row('m', 1)], { previous, next }), [
      'b',
      'm',
      'c',
    ]);
  });

  it('reapply is idempotent and silent when nothing changed', () => {
    const record = chainOf(['a', 'b', 'c'], ['b'], ['c', 'a']);
    assert.equal(
      reappliedChain(['c', 'a'], [], [], { previous: record, next: record }),
      null,
    );
  });

  it('reapply keeps a base middleware added by a later release', () => {
    const record = chainOf(['a', 'b'], ['a'], ['b']);
    assert.deepEqual(
      reappliedChain(['n', 'b'], [], [], { previous: record, next: record }),
      null,
    );
  });

  it('without records, a removed row is reverted and a new row applied', () => {
    assert.deepEqual(reappliedChain(['a', 'm'], [row('m', 1)], [], undefined), ['a']);
    assert.deepEqual(reappliedChain(['a'], [], [row('m', 0)], undefined), ['m', 'a']);
  });
});

describe('detecting a changed record', () => {
  const rows = indexStoredMiddleware([]);
  it('reports a record that appeared, changed or went away', () => {
    const a = indexStoredChains([chainOf(['a', 'b'], ['b'], ['a'])]);
    const b = indexStoredChains([chainOf(['a', 'b'], [], ['b', 'a'])]);
    const none = indexStoredChains([]);
    assert.deepEqual(changedStoredKeys(rows, rows, none, a), ['GET /x']);
    assert.deepEqual(changedStoredKeys(rows, rows, a, b), ['GET /x']);
    assert.deepEqual(changedStoredKeys(rows, rows, b, none), ['GET /x']);
  });

  it('reports nothing for equal records, whatever the stored base or removed order', () => {
    const a = indexStoredChains([chainOf(['a', 'b', 'c'], ['b', 'c'], ['a'])]);
    const b = indexStoredChains([chainOf(['a', 'b'], ['c', 'b'], ['a'])]);
    assert.deepEqual(changedStoredKeys(rows, rows, a, b), []);
    assert.deepEqual(changedStoredKeys(rows, rows, null, null), []);
  });

  it('reports nothing on a first load', () => {
    assert.deepEqual(
      changedStoredKeys(null, rows, null, indexStoredChains([chainOf([], ['b'], [])])),
      [],
    );
  });

  it('treats two absent records as equal and one absent as different', () => {
    assert.equal(sameStoredChain(undefined, undefined), true);
    assert.equal(sameStoredChain(chainOf([], [], []), undefined), false);
  });
});

describe('indexStoredChains', () => {
  it('takes the latest of two records of a route, the same on every replica', () => {
    const older = {
      ...chainOf([], ['x'], []),
      _id: '1',
      updatedAt: '2025-01-01T00:00:00Z',
    };
    const newer = {
      ...chainOf([], ['y'], []),
      _id: '2',
      updatedAt: '2025-01-02T00:00:00Z',
    };
    assert.deepEqual(indexStoredChains([older, newer]).get('GET /x')?.removed, ['y']);
    assert.deepEqual(indexStoredChains([newer, older]).get('GET /x')?.removed, ['y']);
    const tie = {
      ...chainOf([], ['z'], []),
      _id: '3',
      updatedAt: '2025-01-02T00:00:00Z',
    };
    assert.deepEqual(indexStoredChains([tie, newer]).get('GET /x')?.removed, ['z']);
  });

  it('tolerates missing arrays', () => {
    const record = { path: P, action: 'GET' } as unknown as StoredChain;
    assert.deepEqual(indexStoredChains([record]).get('GET /x')?.removed, []);
  });
});

describe('splitOwnRemovals', () => {
  it('lets a caller remove what it injected, and nothing else', () => {
    const rows = [row('deny', 0, 'router:1'), row('other', 1, 'auth:1')];
    const result = splitOwnRemovals(
      ['deny', 'other', 'base'],
      ['base'],
      rows,
      'router:1',
    );
    assert.deepEqual(result.own, ['deny']);
    assert.deepEqual(result.route, ['other', 'base']);
  });

  it('lets a caller remove rows it may delete, but nothing the module declares', () => {
    const rows = [row('gone', 0, 'router:0'), row('both', 1, 'router:0')];
    const removals = (mayDeleteRow?: () => boolean) =>
      splitOwnRemovals(['gone', 'both'], [], rows, 'router:1', ['both'], mayDeleteRow)
        .own;
    assert.deepEqual(removals(), []);
    assert.deepEqual(
      removals(() => true),
      ['gone'],
    );
  });

  it('keeps a middleware that stays in the patch', () => {
    const result = splitOwnRemovals(['deny'], ['deny'], [row('deny', 0)], 'router:1');
    assert.deepEqual(result.own, []);
  });
});

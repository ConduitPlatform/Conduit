import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyStoredChain,
  changedStoredKeys,
  indexStoredMiddleware,
  parseMiddlewarePatchedEvent,
  planRegistration,
  planTrustedRegistration,
  reappliedChain,
  sameStoredRows,
  type StoredMiddleware,
  type StoredPatchIndex,
  unregisteredStored,
  storedAfterPatch,
  withStoredPatch,
} from '../src/admin/middlewarePatch.ts';

import { createSingleFlight } from '../src/utils/singleFlight.ts';

const route = (path: string, middlewares: string[] = [], extra = {}) => ({
  options: { path, action: 'GET', middlewares, ...extra },
});
const row = (path: string, middleware: string, position: number) => ({
  path,
  action: 'GET',
  middleware,
  position,
});

describe('applyStoredChain', () => {
  it('inserts at the stored positions', () => {
    assert.deepEqual(
      applyStoredChain(['a', 'b'], [row('/x', 'm', 1), row('/x', 'n', 0)]),
      ['n', 'm', 'a', 'b'],
    );
  });

  it('is idempotent and clamps positions past the end', () => {
    const stored = [row('/x', 'm', 9)];
    const once = applyStoredChain(['a'], stored);
    assert.deepEqual(once, ['a', 'm']);
    assert.deepEqual(applyStoredChain(once, stored), once);
  });

  it('ignores invalid positions and does not mutate the input', () => {
    const chain = ['a'];
    assert.deepEqual(applyStoredChain(chain, [row('/x', 'm', -1)]), ['a']);
    applyStoredChain(chain, [row('/x', 'm', 0)]);
    assert.deepEqual(chain, ['a']);
    assert.deepEqual(applyStoredChain(undefined, undefined), []);
  });
});

describe('planRegistration', () => {
  const index = indexStoredMiddleware([row('/x', 'm', 1)]);

  it('a replay of the original definitions over a patched route is a no-op', () => {
    const held = [route('/x', ['a', 'm'])];
    const plan = planRegistration(held, [route('/x', ['a'])], index);
    assert.equal(plan.changed, false);
    assert.deepEqual(plan.routes, held);
    assert.equal(plan.needsApply, false);
  });

  it('a changed definition is taken with the patch applied', () => {
    const held = [route('/x', ['a', 'm'])];
    const plan = planRegistration(
      held,
      [route('/x', ['b'], { description: 'new' })],
      index,
    );
    assert.equal(plan.changed, true);
    assert.deepEqual(plan.routes[0].options.middlewares, ['b', 'm']);
    assert.equal((plan.routes[0].options as { description?: string }).description, 'new');
  });

  it('routes delivered by the bus get the patch on the receiving replica', () => {
    const plan = planRegistration(undefined, [route('/x', ['a']), route('/y')], index);
    assert.equal(plan.changed, true);
    assert.deepEqual(plan.routes[0].options.middlewares, ['a', 'm']);
    assert.deepEqual(plan.routes[1].options.middlewares, []);
  });

  it('already patched incoming routes are left as they are', () => {
    const plan = planRegistration(undefined, [route('/x', ['a', 'm'])], index);
    assert.deepEqual(plan.routes[0].options.middlewares, ['a', 'm']);
  });

  it('without loaded patches it always changes and asks for an apply run', () => {
    const held = [route('/x', ['a'])];
    const plan = planRegistration(held, [route('/x', ['a'])], null);
    assert.equal(plan.changed, true);
    assert.equal(plan.needsApply, true);
  });

  it('does not mutate the incoming definitions', () => {
    const incoming = [route('/x', ['a'])];
    withStoredPatch(incoming, index);
    assert.deepEqual(incoming[0].options.middlewares, ['a']);
  });
});

describe('storedAfterPatch', () => {
  it('drops removed rows, renumbers kept ones and adds injected ones', () => {
    const current = [row('/x', 'm', 1), row('/x', 'old', 2)];
    const result = storedAfterPatch(
      current,
      '/x',
      'GET',
      ['n', 'a', 'm'],
      ['n'],
      ['old'],
    );
    assert.deepEqual(
      result.map(r => [r.middleware, r.position]),
      [
        ['m', 2],
        ['n', 0],
      ],
    );
  });
});

describe('trusted (bus and state) registration', () => {
  const index = indexStoredMiddleware([row('/x', 'm', 1)]);

  it('keeps a middleware the sender removed even though the local copy still lists it', () => {
    const held = [route('/x', ['a', 'm'])];
    const sent = [route('/x', ['a'])];
    const plan = planTrustedRegistration(held, sent);
    assert.deepEqual(plan.routes[0].options.middlewares, ['a']);
    assert.equal(plan.changed, true);
    // the stale copy is not consulted: the same routes through the patching plan differ
    assert.deepEqual(planRegistration(held, sent, index).routes[0].options.middlewares, [
      'a',
      'm',
    ]);
  });

  it('an identical delivery is no change, and always asks for the follow-up apply', () => {
    const held = [route('/x', ['a', 'm'])];
    const plan = planTrustedRegistration(held, [route('/x', ['a', 'm'])]);
    assert.equal(plan.changed, false);
    assert.equal(plan.needsApply, true);
  });

  it('routes of an old sender are patched by the follow-up apply, from fresh rows', () => {
    const sent = [route('/x', ['a'])];
    const taken = planTrustedRegistration(undefined, sent).routes;
    assert.deepEqual(taken[0].options.middlewares, ['a']);
    const fresh = indexStoredMiddleware([row('/x', 'm', 1)]).get('GET /x');
    assert.deepEqual(applyStoredChain(taken[0].options.middlewares, fresh), ['a', 'm']);
    // a row removed meanwhile is not in the fresh read, so it is not added back
    assert.deepEqual(applyStoredChain(taken[0].options.middlewares, []), ['a']);
  });
});

describe('storedAfterPatch removal and reorder', () => {
  it('a removed middleware leaves the copy', () => {
    const current = [row('/x', 'm', 1), row('/x', 'n', 2)];
    const result = storedAfterPatch(current, '/x', 'GET', ['a', 'n'], [], ['m']);
    assert.deepEqual(
      result.map(r => [r.middleware, r.position]),
      [['n', 1]],
    );
    // and a replay over the route no longer adds it
    assert.deepEqual(applyStoredChain(['a'], result), ['a', 'n']);
  });

  it('a reorder renumbers the kept rows', () => {
    const current = [row('/x', 'm', 1), row('/x', 'n', 2)];
    const result = storedAfterPatch(current, '/x', 'GET', ['n', 'a', 'm'], [], []);
    assert.deepEqual(
      result.map(r => [r.middleware, r.position]),
      [
        ['m', 2],
        ['n', 0],
      ],
    );
    assert.deepEqual(applyStoredChain(['a'], result), ['n', 'a', 'm']);
  });
});

describe('unregistered stored middleware', () => {
  const index = indexStoredMiddleware([row('/x', 'm', 1), row('/x', 'gone', 0)]);
  const filter = (skipped: string[] = []) => ({
    isRegistered: (name: string) => name !== 'gone',
    onSkipped: (name: string) => skipped.push(name),
  });

  it('leaves out a middleware that is not registered, keeps the others', () => {
    const skipped: string[] = [];
    const plan = planRegistration(
      undefined,
      [route('/x', ['a'])],
      index,
      filter(skipped),
    );
    assert.deepEqual(plan.routes[0].options.middlewares, ['a', 'm']);
    assert.deepEqual(skipped, ['gone']);
    assert.equal(plan.needsApply, true);
  });

  it('a replay stays a no-op while the middleware is missing', () => {
    const held = planRegistration(
      undefined,
      [route('/x', ['a'])],
      index,
      filter(),
    ).routes;
    const again = planRegistration(held, [route('/x', ['a'])], index, filter());
    assert.equal(again.changed, false);
  });

  it('is taken once it is registered', () => {
    const plan = planRegistration(undefined, [route('/x', ['a'])], index, {
      isRegistered: () => true,
    });
    assert.deepEqual(plan.routes[0].options.middlewares, ['gone', 'm', 'a']);
    assert.equal(plan.needsApply, false);
  });
});

describe('changedStoredKeys', () => {
  const a = indexStoredMiddleware([row('/x', 'm', 1)]);

  it('reports nothing without a previous copy or when nothing changed', () => {
    assert.deepEqual(changedStoredKeys(null, a), []);
    assert.deepEqual(
      changedStoredKeys(a, indexStoredMiddleware([row('/x', 'm', 1)])),
      [],
    );
  });

  it('reports added, changed and removed routes', () => {
    const next = indexStoredMiddleware([row('/x', 'm', 2), row('/y', 'n', 0)]);
    assert.deepEqual(changedStoredKeys(a, next).sort(), ['GET /x', 'GET /y']);
    assert.deepEqual(changedStoredKeys(a, new Map()), ['GET /x']);
  });
});

describe('reappliedChain', () => {
  const m = [row('/x', 'm', 0)];

  it('applies a newly stored row to the registered chain', () => {
    assert.deepEqual(reappliedChain(['a'], undefined, m), ['m', 'a']);
  });

  it('is a no-op when the route already serves the stored chain', () => {
    assert.equal(reappliedChain(['m', 'a'], m, m), null);
  });

  it('reverts a removed row to the registered chain', () => {
    assert.deepEqual(reappliedChain(['m', 'a'], m, undefined), ['a']);
  });

  it('moves a changed row', () => {
    assert.deepEqual(reappliedChain(['m', 'a'], m, [row('/x', 'm', 1)]), ['a', 'm']);
  });

  it('leaves out stored middleware that is not registered', () => {
    assert.equal(
      reappliedChain(['a'], undefined, m, () => false),
      null,
    );
    // still stored, not registered: what is in the chain stays
    assert.equal(
      reappliedChain(['m', 'a'], m, m, () => false),
      null,
    );
    // the row is gone: cleaned off even though its middleware is not registered
    assert.deepEqual(
      reappliedChain(['m', 'a'], m, undefined, () => false),
      ['a'],
    );
  });
});

describe('parseMiddlewarePatchedEvent', () => {
  it('reads path and action, rejects anything else', () => {
    assert.deepEqual(
      parseMiddlewarePatchedEvent('{"path":"/x","action":"GET","middlewares":["a"]}'),
      { path: '/x', action: 'GET' },
    );
    assert.equal(parseMiddlewarePatchedEvent('{"path":"/x"}'), null);
    assert.equal(parseMiddlewarePatchedEvent('nope'), null);
  });
});

describe('sameStoredRows and unregisteredStored', () => {
  it('compares rows regardless of order', () => {
    assert.equal(
      sameStoredRows(
        [row('/x', 'm', 0), row('/x', 'n', 1)],
        [row('/x', 'n', 1), row('/x', 'm', 0)],
      ),
      true,
    );
    assert.equal(sameStoredRows([row('/x', 'm', 0)], [row('/x', 'm', 1)]), false);
    assert.equal(sameStoredRows(undefined, []), true);
  });

  it('names the stored middlewares that are not registered', () => {
    assert.deepEqual(
      unregisteredStored([row('/x', 'm', 0), row('/x', 'q', 1)], name => name === 'm'),
      ['q'],
    );
    assert.deepEqual(
      unregisteredStored(undefined, () => false),
      [],
    );
  });
});

describe('reappliedChain with a name that is also in the module chain', () => {
  it('keeps an own middleware that the previous rows did not inject', () => {
    // "q" is in the module's own chain and not registered here: the row was never applied
    const stored = [row('/x', 'q', 0)];
    assert.equal(
      reappliedChain(['q', 'a'], stored, stored, name => name !== 'q'),
      null,
    );
  });

  it('still reverts a row that was injected', () => {
    assert.deepEqual(
      reappliedChain(['m', 'a'], [row('/x', 'm', 0)], [], name => name === 'm'),
      ['a'],
    );
  });
});

describe('refreshing the copy through a single flight', () => {
  // Model of a receiving replica: findMany answers are controlled by the test.
  function replica(read: () => Promise<StoredMiddleware[]>, registered: Set<string>) {
    let copy: StoredPatchIndex | null = null;
    const chains: Record<string, string[]> = { 'GET /x': ['a'], 'GET /y': ['a'] };
    const refresh = createSingleFlight(async () => {
      const rows = await read();
      const previous = copy;
      const next = indexStoredMiddleware(rows);
      copy = next;
      for (const key of changedStoredKeys(previous, next)) {
        const chain = reappliedChain(chains[key], previous?.get(key), next.get(key), n =>
          registered.has(n),
        );
        if (chain) chains[key] = chain;
      }
    });
    return { chains, refresh };
  }

  it('a read that answers late can not put an older copy over a newer one', async () => {
    const afterX = [row('/x', 'm', 0)];
    const afterY = [row('/x', 'm', 0), row('/y', 'm', 0)];
    const answers: ((rows: StoredMiddleware[]) => void)[] = [];
    let reads = 0;
    const { chains, refresh } = replica(
      () => {
        reads++;
        return new Promise(resolve => answers.push(resolve));
      },
      new Set(['a', 'm']),
    );
    const initial = refresh(); // first load: nothing is re-applied
    await new Promise(resolve => setImmediate(resolve));
    answers[0]([]);
    await initial;
    const first = refresh(); // event X
    await new Promise(resolve => setImmediate(resolve));
    const second = refresh(); // event Y while the first read is out
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 2);
    answers[1](afterX);
    await first;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 3);
    answers[2](afterY);
    await second;
    assert.deepEqual(chains, { 'GET /x': ['m', 'a'], 'GET /y': ['m', 'a'] });
  });
});

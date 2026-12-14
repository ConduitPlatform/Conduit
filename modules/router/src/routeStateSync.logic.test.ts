import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  addMissingRoutes,
  parseRouterState,
  stateEntriesMissingFromMemory,
  upsertRouteEntry,
  urlsMissingFromState,
} from './routeStateSync.logic.js';

const r = (n: string) => ({ options: { path: `/${n}`, action: 'GET' } });
const registered = new Set(['a:1', 'b:1', 'c:1']);

describe('parseRouterState', () => {
  it('treats empty, missing and invalid state as absent', () => {
    assert.equal(parseRouterState(null), null);
    assert.equal(parseRouterState(''), null);
    assert.equal(parseRouterState('{nope'), null);
    assert.equal(parseRouterState('7'), null);
    assert.deepEqual(parseRouterState('{"routes":[]}'), { routes: [] });
  });
});

describe('urlsMissingFromState', () => {
  it('reports every held url when the state is absent', () => {
    const held = { 'a:1': [r('a')], 'b:1': [r('b')] };
    assert.deepEqual(urlsMissingFromState(held, null, registered), ['a:1', 'b:1']);
  });

  it('skips urls the state already has', () => {
    const held = { 'a:1': [r('a')], 'b:1': [r('b')] };
    const state = { routes: [{ url: 'a:1', routes: [] }] };
    assert.deepEqual(urlsMissingFromState(held, state, registered), ['b:1']);
  });

  it('skips modules that are no longer registered', () => {
    const held = { 'a:1': [r('a')], 'gone:1': [r('g')] };
    assert.deepEqual(urlsMissingFromState(held, null, registered), ['a:1']);
  });

  it('skips urls without routes', () => {
    assert.deepEqual(urlsMissingFromState({ 'a:1': [] }, null, registered), []);
  });

  it('reports nothing when state is complete', () => {
    const held = { 'a:1': [r('a')] };
    const state = { routes: [{ url: 'a:1', routes: [r('old')] }] };
    assert.deepEqual(urlsMissingFromState(held, state, registered), []);
  });
});

describe('addMissingRoutes', () => {
  it('adds missing entries and keeps the rest of the state', () => {
    const held = { 'a:1': [r('a')], 'b:1': [r('b')] };
    const state = { other: 1, routes: [{ url: 'a:1', routes: [r('newer')] }] };
    const out = addMissingRoutes(state, held, registered);
    assert.deepEqual(out.added, ['b:1']);
    assert.equal(out.state.other, 1);
    assert.deepEqual(out.state.routes, [
      { url: 'a:1', routes: [r('newer')] },
      { url: 'b:1', routes: [r('b')], generation: 1 },
    ]);
  });

  it('never overwrites an entry that appeared since the check', () => {
    const held = { 'a:1': [r('stale')] };
    // the decision is taken on the state inside the lock, not on an earlier read
    const state = { routes: [{ url: 'a:1', routes: [r('fresh')] }] };
    const out = addMissingRoutes(state, held, registered);
    assert.deepEqual(out.added, []);
    assert.equal(out.state, state);
  });

  it('creates the routes array when the state has none', () => {
    const out = addMissingRoutes({}, { 'c:1': [r('c')] }, registered);
    assert.deepEqual(out.state.routes, [{ url: 'c:1', routes: [r('c')], generation: 1 }]);
  });
});

const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

describe('upsertRouteEntry', () => {
  it('adds a missing entry and reports a change', () => {
    const result = upsertRouteEntry({ routes: [] }, 'a:1', [r('a')], eq);
    assert.equal(result.changed, true);
    assert.deepEqual(result.state.routes, [
      { routes: [r('a')], url: 'a:1', generation: 1 },
    ]);
    assert.equal(upsertRouteEntry(null, 'a:1', [r('a')], eq).changed, true);
  });

  it('leaves an identical entry alone, so a replay writes and publishes nothing', () => {
    const state = { routes: [{ url: 'a:1', routes: [r('a')] }] };
    const result = upsertRouteEntry(state, 'a:1', [r('a')], eq);
    assert.equal(result.changed, false);
    assert.equal(result.state, state);
  });

  it('replaces a differing entry in place and keeps the others', () => {
    const state = {
      routes: [
        { url: 'a:1', routes: [r('old')] },
        { url: 'b:1', routes: [r('b')] },
      ],
    };
    const result = upsertRouteEntry(state, 'a:1', [r('a')], eq);
    assert.equal(result.changed, true);
    assert.deepEqual(result.state.routes, [
      { routes: [r('a')], url: 'a:1', generation: 1 },
      { url: 'b:1', routes: [r('b')] },
    ]);
  });
});

describe('stateEntriesMissingFromMemory', () => {
  const state = {
    routes: [
      { url: 'a:1', routes: [r('a')] },
      { url: 'b:1', routes: [r('b')] },
      { url: 'c:1', routes: [r('c')] },
      { url: 'a:1', routes: [] },
    ],
  };

  it('reports registered urls the state has and memory lacks', () => {
    const missing = stateEntriesMissingFromMemory(state, { 'a:1': [r('a')] }, registered);
    assert.deepEqual(
      missing.map(e => e.url),
      ['b:1', 'c:1'],
    );
  });

  it('skips modules no longer registered, empty entries and absent state', () => {
    assert.deepEqual(
      stateEntriesMissingFromMemory(state, {}, new Set(['b:1'])).map(e => e.url),
      ['b:1'],
    );
    assert.deepEqual(stateEntriesMissingFromMemory(null, {}, registered), []);
    assert.deepEqual(
      stateEntriesMissingFromMemory(
        { routes: [{ url: 'a:1', routes: [] }] },
        {},
        registered,
      ),
      [],
    );
  });
});

describe('declared chains in route entries', () => {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const declared = { 'GET /a': ['auth', 'x'] };

  it('writes them with the routes and stays silent on a replay', () => {
    const first = upsertRouteEntry(null, 'a:1', [r('a')], same, declared);
    assert.equal(first.changed, true);
    assert.deepEqual(first.state.routes, [
      { routes: [r('a')], url: 'a:1', declared, generation: 1 },
    ]);
    assert.equal(
      upsertRouteEntry(first.state, 'a:1', [r('a')], same, declared).changed,
      false,
    );
  });

  it('a different declared chain is a difference, a missing one in the entry too', () => {
    const legacy = upsertRouteEntry(null, 'a:1', [r('a')], same).state;
    assert.equal(legacy.routes![0].declared, undefined);
    const upgraded = upsertRouteEntry(legacy, 'a:1', [r('a')], same, declared);
    assert.equal(upgraded.changed, true);
    assert.deepEqual(upgraded.state.routes![0].declared, declared);
    const changed = upsertRouteEntry(upgraded.state, 'a:1', [r('a')], same, {
      'GET /a': ['x'],
    });
    assert.equal(changed.changed, true);
  });

  it('a caller without declared chains does not make a difference', () => {
    const stored = upsertRouteEntry(null, 'a:1', [r('a')], same, declared).state;
    assert.equal(upsertRouteEntry(stored, 'a:1', [r('a')], same).changed, false);
  });

  it('are written back with the routes that were missing', () => {
    const result = addMissingRoutes(
      { routes: [] },
      { 'a:1': [r('a')] },
      registered,
      url => (url === 'a:1' ? declared : undefined),
    );
    assert.deepEqual(result.state.routes, [
      { url: 'a:1', routes: [r('a')], declared, generation: 1 },
    ]);
  });
});

describe('change tokens in route entries', () => {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const declared = { 'GET /a': ['x'] };

  it('are assigned under the lock, one more with every change', () => {
    const first = upsertRouteEntry(null, 'a:1', [r('a')], same, declared);
    assert.equal(first.generation, 1);
    assert.equal(first.state.routes![0].generation, 1);
    // a replay of the same content writes and publishes nothing, and says the number
    const replay = upsertRouteEntry(first.state, 'a:1', [r('a')], same, declared);
    assert.equal(replay.changed, false);
    assert.equal(replay.generation, 1);
    const next = upsertRouteEntry(first.state, 'a:1', [r('b')], same, declared);
    assert.equal(next.changed, true);
    assert.equal(next.generation, 2);
  });

  it('a stamp of the wall-clock version in an entry is ignored', () => {
    const state = { routes: [{ url: 'a:1', routes: [r('a')], registeredAt: 5e12 }] };
    const next = upsertRouteEntry(state as never, 'a:1', [r('b')], same);
    assert.equal(next.generation, 1);
    assert.equal('registeredAt' in next.state.routes![0], false);
  });

  it('a compare-and-swap is written only while the entry has the token it was made on', () => {
    const first = upsertRouteEntry(null, 'a:1', [r('a')], same, declared);
    const newer = upsertRouteEntry(first.state, 'a:1', [r('b')], same, declared);
    const refused = upsertRouteEntry(newer.state, 'a:1', [r('c')], same, declared, 1);
    assert.equal(refused.refused, true);
    assert.equal(refused.changed, false);
    const written = upsertRouteEntry(newer.state, 'a:1', [r('c')], same, declared, 2);
    assert.equal(written.changed, true);
    assert.equal(written.generation, 3);
    // an entry that is gone, or has no token, is as it was when the module registered
    assert.equal(
      upsertRouteEntry(null, 'a:1', [r('c')], same, declared, 'absent').changed,
      true,
    );
    const old = { routes: [{ url: 'a:1', routes: [r('a')] }] };
    assert.equal(
      upsertRouteEntry(old, 'a:1', [r('c')], same, declared, 'unnumbered').changed,
      true,
    );
    assert.equal(upsertRouteEntry(old, 'a:1', [r('c')], same, declared, 4).refused, true);
    // content the state already has is no conflict
    assert.equal(
      upsertRouteEntry(newer.state, 'a:1', [r('b')], same, declared, 1).refused,
      false,
    );
  });

  it('are given to the entries that were missing, like any other write', () => {
    const result = addMissingRoutes(
      { routes: [] },
      { 'a:1': [r('a')] },
      registered,
      () => declared,
    );
    assert.equal(result.state.routes![0].generation, 1);
    assert.deepEqual(result.generations, { 'a:1': 1 });
  });
});

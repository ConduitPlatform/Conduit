import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  addMissingRoutes,
  parseRouterState,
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
      { url: 'b:1', routes: [r('b')] },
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
    assert.deepEqual(out.state.routes, [{ url: 'c:1', routes: [r('c')] }]);
  });
});

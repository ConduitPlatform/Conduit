import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRouterStartedHandler, ROUTER_STARTED_CHANNEL } from './routerStarted.ts';

function harness(overrides: { isRouter?: boolean; maxSeen?: number } = {}) {
  const state = { shuttingDown: false, hasRoutes: true, triggers: 0 };
  const handler = createRouterStartedHandler({
    isRouter: overrides.isRouter ?? false,
    isShuttingDown: () => state.shuttingDown,
    hasClientRoutes: () => state.hasRoutes,
    trigger: () => {
      state.triggers++;
    },
    maxSeen: overrides.maxSeen,
  });
  return { state, handler };
}

describe('router:started handler', () => {
  it('uses the channel the router publishes on', () => {
    assert.equal(ROUTER_STARTED_CHANNEL, 'router:started');
  });

  it('replays once per router instance id', () => {
    const { state, handler } = harness();
    handler('router-a');
    handler('router-a');
    assert.equal(state.triggers, 1);
    handler('router-b');
    assert.equal(state.triggers, 2);
    handler(' router-b\n');
    assert.equal(state.triggers, 2);
  });

  it('does nothing in the router itself, during shutdown, or without client routes', () => {
    const router = harness({ isRouter: true });
    router.handler('x');
    assert.equal(router.state.triggers, 0);

    const down = harness();
    down.state.shuttingDown = true;
    down.handler('x');
    assert.equal(down.state.triggers, 0);

    const none = harness();
    none.state.hasRoutes = false;
    none.handler('x');
    assert.equal(none.state.triggers, 0);
  });

  it('does not count an id seen while it had nothing to announce as unseen later', () => {
    const { state, handler } = harness();
    state.hasRoutes = false;
    handler('r1');
    state.hasRoutes = true;
    // routes registered since went straight to that router: no replay needed
    handler('r1');
    assert.equal(state.triggers, 0);
  });

  it('remembers a bounded number of ids and announces for an id without payload', () => {
    const { state, handler } = harness({ maxSeen: 2 });
    for (const id of ['a', 'b', 'c']) handler(id);
    assert.equal(state.triggers, 3);
    handler('a'); // forgotten
    assert.equal(state.triggers, 4);
    handler('');
    handler('');
    assert.equal(state.triggers, 6);
  });
});

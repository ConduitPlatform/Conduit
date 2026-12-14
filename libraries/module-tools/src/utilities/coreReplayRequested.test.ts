import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CORE_REPLAY_REQUESTED_CHANNEL,
  createCoreReplayRequestedHandler,
} from './coreReplayRequested.ts';

function harness(overrides: { maxSeen?: number } = {}) {
  const state = { shuttingDown: false, registered: true, triggers: 0 };
  const handler = createCoreReplayRequestedHandler({
    isShuttingDown: () => state.shuttingDown,
    isRegistered: () => state.registered,
    trigger: () => {
      state.triggers++;
    },
    maxSeen: overrides.maxSeen,
  });
  return { state, handler };
}

describe('core:replay-requested handler', () => {
  it('uses the channel core publishes on', () => {
    assert.equal(CORE_REPLAY_REQUESTED_CHANNEL, 'core:replay-requested');
  });

  it('replays once per request id', () => {
    const { state, handler } = harness();
    handler('req-a');
    handler('req-a');
    assert.equal(state.triggers, 1);
    handler('req-b');
    assert.equal(state.triggers, 2);
    handler(' req-b\n');
    assert.equal(state.triggers, 2);
  });

  it('does nothing during shutdown or before the module registered', () => {
    const down = harness();
    down.state.shuttingDown = true;
    down.handler('x');
    assert.equal(down.state.triggers, 0);

    const early = harness();
    early.state.registered = false;
    early.handler('x');
    assert.equal(early.state.triggers, 0);
    // the request was not consumed: a repeat once registered is still honoured
    early.state.registered = true;
    early.handler('x');
    assert.equal(early.state.triggers, 1);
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

  it('ignores a payload that is not a string without throwing', () => {
    const { state, handler } = harness();
    handler(undefined as unknown as string);
    assert.equal(state.triggers, 1);
  });
});

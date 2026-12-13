import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CORE_REPLAY_REQUESTED_CHANNEL,
  createReplayRequester,
} from '../src/utils/replayRequest.ts';
import { AnnounceLimiter } from '../src/admin/middlewarePatch.ts';

function harness(publish?: (channel: string, id: string) => unknown) {
  const state = { now: 0, ids: 0, stopped: false };
  const published: { channel: string; id: string }[] = [];
  const warnings: string[] = [];
  const requester = createReplayRequester({
    limiter: new AnnounceLimiter(1000),
    publish: (channel, id) => {
      published.push({ channel, id });
      return publish?.(channel, id);
    },
    newId: () => `id-${++state.ids}`,
    now: () => state.now,
    warn: message => warnings.push(message),
    isStopped: () => state.stopped,
  });
  return { state, published, warnings, requester };
}

describe('core replay requests', () => {
  it('publish on the channel the modules subscribe to, with a fresh id each', () => {
    assert.equal(CORE_REPLAY_REQUESTED_CHANNEL, 'core:replay-requested');
    const { state, published, requester } = harness();
    requester.request();
    state.now = 5000;
    requester.request();
    assert.deepEqual(published, [
      { channel: 'core:replay-requested', id: 'id-1' },
      { channel: 'core:replay-requested', id: 'id-2' },
    ]);
  });

  it('are limited to one per interval, and the one made in between waits for the flush', () => {
    const { state, published, requester } = harness();
    requester.request();
    state.now = 100;
    requester.request();
    requester.request();
    requester.flush();
    assert.equal(published.length, 1);
    state.now = 1000;
    requester.flush();
    assert.equal(published.length, 2);
    // nothing wanted any more
    state.now = 5000;
    requester.flush();
    assert.equal(published.length, 2);
  });

  it('are never made while idle', () => {
    const { state, published, requester } = harness();
    for (let i = 0; i < 5; i++) {
      state.now += 5000;
      requester.flush();
    }
    assert.equal(published.length, 0);
  });

  it('never throw or reject, whatever the bus does', async () => {
    const sync = harness(() => {
      throw new Error('bus down');
    });
    sync.requester.request();
    assert.equal(sync.warnings.length, 1);
    assert.match(sync.warnings[0], /bus down/);

    const async_ = harness(() => Promise.reject(new Error('lost')));
    async_.requester.request();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(async_.warnings.length, 1);
    assert.match(async_.warnings[0], /lost/);
  });

  it('publish nothing once stopped', () => {
    const { state, published, requester } = harness();
    state.stopped = true;
    requester.request();
    assert.equal(published.length, 0);
  });
});

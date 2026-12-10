import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  mergePeerEdges,
  peerTransitionsToFire,
  replayPeerEvents,
  type PeerEdge,
} from './peerTransitions.ts';

function run(
  batches: Record<string, boolean>[],
  edges: Record<string, PeerEdge>,
): [string, boolean][] {
  let state: Record<string, boolean> = {};
  const fired: [string, boolean][] = [];
  for (const batch of batches) {
    const { fire, next } = peerTransitionsToFire(state, batch, edges);
    fired.push(...fire);
    state = next;
  }
  return fired;
}

describe('peerTransitionsToFire', () => {
  it('fires a rising peer again after it goes down and comes back up', () => {
    const fired = run(
      [{ authorization: true }, { authorization: false }, { authorization: true }],
      { authorization: 'rising' },
    );
    assert.deepEqual(fired, [
      ['authorization', true],
      ['authorization', true],
    ]);
  });

  it('does not fire a rising peer when it goes down', () => {
    const fired = run([{ email: false }], { email: 'rising' });
    assert.deepEqual(fired, []);
  });

  it('fires a falling peer only when it goes down', () => {
    const fired = run([{ router: true }, { router: false }, { router: true }], {
      router: 'falling',
    });
    assert.deepEqual(fired, [['router', false]]);
  });

  it('fires a both-edge peer on every change', () => {
    const fired = run([{ sms: true }, { sms: false }], { sms: 'both' });
    assert.deepEqual(fired, [
      ['sms', true],
      ['sms', false],
    ]);
  });

  it('does not re-fire a peer whose state did not change in a batch', () => {
    const fired = run([{ authorization: true }, { authorization: true, email: true }], {
      authorization: 'rising',
      email: 'rising',
    });
    assert.deepEqual(fired, [
      ['authorization', true],
      ['email', true],
    ]);
  });
});

describe('replayPeerEvents', () => {
  it('fires a rising peer again when it goes down and up in one flush', () => {
    const { fire, next } = replayPeerEvents(
      { authorization: true },
      [
        ['authorization', false],
        ['authorization', true],
      ],
      { authorization: 'rising' },
    );
    assert.deepEqual(fire, [['authorization', true]]);
    assert.deepEqual(next, { authorization: true });
  });

  it('ignores repeated events that do not change state', () => {
    const { fire } = replayPeerEvents(
      {},
      [
        ['router', true],
        ['router', true],
      ],
      { router: 'rising' },
    );
    assert.deepEqual(fire, [['router', true]]);
  });
});

describe('mergePeerEdges', () => {
  it('defaults to rising', () => {
    assert.deepEqual(mergePeerEdges([{ module: 'router' }]), { router: 'rising' });
  });

  it('watches both edges when a peer is listed with different edges', () => {
    const edges = mergePeerEdges([
      { module: 'authentication', edge: 'rising' },
      { module: 'authentication', edge: 'falling' },
      { module: 'router', edge: 'rising' },
      { module: 'router', edge: 'rising' },
    ]);
    assert.deepEqual(edges, { authentication: 'both', router: 'rising' });
  });
});

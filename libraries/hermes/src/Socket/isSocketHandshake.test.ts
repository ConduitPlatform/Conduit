import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isSocketHandshake, markSocketHandshake } from './isSocketHandshake.js';

type Req = { url?: string; originalUrl?: string };
const marked = (req: Req): Req => {
  markSocketHandshake(req);
  return req;
};

describe('isSocketHandshake', () => {
  it('is false for unmarked requests', () => {
    assert.equal(
      isSocketHandshake({ url: '/events/?EIO=4&transport=polling&t=abc' }),
      false,
    );
  });

  it('matches Engine.IO handshake query params only', () => {
    assert.equal(
      isSocketHandshake(marked({ url: '/events/?EIO=4&transport=polling&t=abc' })),
      true,
    );
    assert.equal(
      isSocketHandshake(marked({ url: '/realtime/?EIO=4&transport=websocket' })),
      true,
    );
  });

  it('rejects HTTP routes that merely mention realtime or established sessions', () => {
    assert.equal(
      isSocketHandshake(marked({ url: '/realtime/ticket?EIO=4&transport=polling' })),
      false,
    );
    assert.equal(isSocketHandshake(marked({ url: '/realtime/ticket' })), false);
    assert.equal(isSocketHandshake(marked({ originalUrl: '/realtime' })), false);
    assert.equal(
      isSocketHandshake(marked({ url: '/graphql?EIO=4&transport=polling' })),
      false,
    );
    assert.equal(
      isSocketHandshake(marked({ url: '/events/?EIO=4&transport=polling&sid=abc' })),
      false,
    );
  });
});

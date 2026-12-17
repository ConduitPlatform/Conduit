import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  jwksHasKid,
  JWKS_REFETCH_INTERVAL_MS,
  mayRefetchJwks,
  parseJwks,
} from './jwks.logic.js';

describe('jwks.logic', () => {
  it('parses a key list and rejects anything else', () => {
    assert.deepEqual(parseJwks({ keys: [{ kid: 'a', kty: 'RSA' }], extra: 1 }), {
      keys: [{ kid: 'a', kty: 'RSA' }],
    });
    for (const bad of [null, [], {}, { keys: 'x' }, { keys: [1] }]) {
      assert.throws(() => parseJwks(bad));
    }
  });

  it('finds a kid', () => {
    const jwks = { keys: [{ kid: 'a', kty: 'RSA' }] };
    assert.equal(jwksHasKid(jwks, 'a'), true);
    assert.equal(jwksHasKid(jwks, 'b'), false);
    assert.equal(jwksHasKid(jwks, undefined), true);
    assert.equal(jwksHasKid({ keys: [] }, undefined), false);
  });

  it('rate limits refetches to one per interval', () => {
    const now = 1_000_000;
    assert.equal(mayRefetchJwks(undefined, now), true);
    assert.equal(mayRefetchJwks(now - 1000, now), false);
    assert.equal(mayRefetchJwks(now - JWKS_REFETCH_INTERVAL_MS, now), true);
  });
});

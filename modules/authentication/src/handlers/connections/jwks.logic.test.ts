import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  jwksHasKid,
  JWKS_REFETCH_INTERVAL_MS,
  mayRefetchJwks,
  parseJwks,
  jwksNeedsRefetch,
  JWKS_MAX_AGE_MS,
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

describe('jwksNeedsRefetch', () => {
  const now = 10_000_000;
  const jwks = { keys: [{ kid: 'a', kty: 'RSA' }] };
  const entry = (age: number, attempted = age) => ({
    jwks,
    fetchedAt: now - age,
    attemptedAt: now - attempted,
  });

  it('fetches when nothing is cached', () => {
    assert.equal(jwksNeedsRefetch(undefined, 'a', now), true);
  });

  it('keeps a fresh set that has the kid', () => {
    assert.equal(jwksNeedsRefetch(entry(60_000), 'a', now), false);
  });

  it('refetches a set past its max age even when the kid is known', () => {
    assert.equal(jwksNeedsRefetch(entry(JWKS_MAX_AGE_MS), 'a', now), true);
    assert.equal(jwksNeedsRefetch(entry(JWKS_MAX_AGE_MS - 1), 'a', now), false);
  });

  it('rate limits by the last attempt, also for an expired set', () => {
    assert.equal(jwksNeedsRefetch(entry(JWKS_MAX_AGE_MS, 1000), 'a', now), false);
    assert.equal(jwksNeedsRefetch(entry(60_000, 1000), 'zzz', now), false);
  });

  it('refetches an unknown kid and kid-less tokens once the window has passed', () => {
    assert.equal(jwksNeedsRefetch(entry(60_000), 'zzz', now), true);
    assert.equal(jwksNeedsRefetch(entry(60_000), undefined, now), true);
    assert.equal(jwksNeedsRefetch(entry(1000), undefined, now), false);
  });
});

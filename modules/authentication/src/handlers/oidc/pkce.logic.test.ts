import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isValidCodeChallenge,
  isValidCodeVerifier,
  s256Challenge,
  verifyPkce,
} from './pkce.logic.js';

// RFC 7636 appendix B
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

describe('PKCE', () => {
  it('computes the RFC 7636 S256 challenge', () => {
    assert.equal(s256Challenge(VERIFIER), CHALLENGE);
  });

  it('verifies the matching verifier only', () => {
    assert.equal(verifyPkce(VERIFIER, CHALLENGE), true);
    assert.equal(verifyPkce(VERIFIER.replace('d', 'e'), CHALLENGE), false);
    assert.equal(verifyPkce(undefined, CHALLENGE), false);
  });

  it('rejects a verifier of the wrong length or alphabet', () => {
    assert.equal(isValidCodeVerifier('a'.repeat(42)), false);
    assert.equal(isValidCodeVerifier('a'.repeat(43)), true);
    assert.equal(isValidCodeVerifier('a'.repeat(128)), true);
    assert.equal(isValidCodeVerifier('a'.repeat(129)), false);
    assert.equal(isValidCodeVerifier(`${'a'.repeat(42)}!`), false);
    assert.equal(verifyPkce('a'.repeat(42), s256Challenge('a'.repeat(42))), false);
  });

  it('only accepts 43 character base64url challenges', () => {
    assert.equal(isValidCodeChallenge(CHALLENGE), true);
    assert.equal(isValidCodeChallenge(`${CHALLENGE}=`), false);
    assert.equal(isValidCodeChallenge(CHALLENGE.slice(1)), false);
    assert.equal(isValidCodeChallenge(undefined), false);
  });
});

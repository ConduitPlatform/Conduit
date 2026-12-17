import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  ensureOidcSigning,
  generateOidcKeypair,
  oidcOverlapMs,
  rotateOidc,
} from './oidcSigningKeys.logic.js';
import { emptySigning, previousKeyActive } from './signingKeys.logic.js';

describe('OIDC signing keys', () => {
  it('generates an RSA 2048 PEM keypair with a stable kid', () => {
    const pair = generateOidcKeypair();
    const key = crypto.createPublicKey(pair.publicKey);
    assert.equal(key.asymmetricKeyType, 'rsa');
    assert.equal(key.asymmetricKeyDetails?.modulusLength, 2048);
    assert.equal(crypto.createPrivateKey(pair.privateKey).asymmetricKeyType, 'rsa');
    assert.equal(pair.kid.length, 16);
  });

  it('ensure keeps a present keypair and fills an empty one', () => {
    const first = ensureOidcSigning(emptySigning());
    assert.deepEqual(ensureOidcSigning(first), first);
    assert.ok(first.kid && first.publicKey && first.privateKey);
  });

  it('rotation keeps the old key published for max token lifetime plus cache time', () => {
    assert.equal(oidcOverlapMs(), (3600 + 600) * 1000);
    const first = ensureOidcSigning(emptySigning());
    const now = 1_000_000;
    const next = rotateOidc(first, now);
    assert.notEqual(next.kid, first.kid);
    assert.equal(next.previousKid, first.kid);
    assert.equal(next.previousPublicKey, first.publicKey);
    assert.equal(next.previousRetiredAt, now + 4_200_000);
    assert.equal(previousKeyActive(next, now + 4_199_999), true);
    assert.equal(previousKeyActive(next, now + 4_200_000), false);
  });

  it('rotating an empty keyset just mints', () => {
    const next = rotateOidc(emptySigning(), 5);
    assert.ok(next.kid);
    assert.equal(next.previousKid, '');
    assert.equal(next.previousRetiredAt, 0);
  });
});

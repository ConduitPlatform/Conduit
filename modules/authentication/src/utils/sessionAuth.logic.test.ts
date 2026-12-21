import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  authClaims,
  authFromClaims,
  authFromRefreshRow,
  completeSecondFactor,
  initialSessionAuth,
  normalizeAmr,
  resolveSessionAuth,
  toRfc8176Amr,
} from './sessionAuth.logic.js';

describe('session auth', () => {
  it('records the primary method and the login time', () => {
    assert.deepEqual(initialSessionAuth('pwd', 100), { authTime: 100, amr: ['pwd'] });
    assert.deepEqual(initialSessionAuth(undefined, 100), { authTime: 100, amr: [] });
  });

  it('a second factor keeps the first factor time and adds mfa', () => {
    const prior = initialSessionAuth('pwd', 100);
    assert.deepEqual(completeSecondFactor(prior, 'otp', 160), {
      authTime: 100,
      amr: ['pwd', 'otp', 'mfa'],
    });
    assert.deepEqual(completeSecondFactor(null, 'sms', 160), {
      authTime: 160,
      amr: ['sms', 'mfa'],
    });
  });

  it('normalizes amr: strings only, unique, capped', () => {
    assert.deepEqual(normalizeAmr(['pwd', '', 3, 'pwd', 'otp']), ['pwd', 'otp']);
    assert.deepEqual(normalizeAmr(undefined), []);
    assert.equal(normalizeAmr(Array.from({ length: 20 }, (_, i) => `m${i}`)).length, 8);
  });

  it('claims omit empty amr and round trip', () => {
    assert.deepEqual(authClaims({ authTime: 5, amr: [] }), { atm: 5 });
    assert.deepEqual(authClaims({ authTime: 5, amr: ['pwd'] }), { atm: 5, amr: ['pwd'] });
    assert.deepEqual(authClaims(null), {});
    assert.deepEqual(authFromClaims({ atm: 5, amr: ['pwd'] }), {
      authTime: 5,
      amr: ['pwd'],
    });
    assert.equal(authFromClaims({ amr: ['pwd'] }), null);
    assert.equal(authFromClaims({ atm: 'x' }), null);
  });

  it('reads a refresh row, falling back to issuedAt for old rows', () => {
    assert.deepEqual(
      authFromRefreshRow({ authTime: new Date(2_000_000), amr: ['oauth'] }),
      { authTime: 2000, amr: ['oauth'] },
    );
    assert.deepEqual(authFromRefreshRow({ issuedAt: new Date(3_000_000), amr: [''] }), {
      authTime: 3000,
      amr: [],
    });
    assert.equal(authFromRefreshRow({}), null);
    assert.equal(authFromRefreshRow(null), null);
  });

  it('resolves claims first, then the row, then the token issue time', () => {
    const row = { authTime: new Date(1_000_000), amr: ['sms'] };
    assert.deepEqual(
      resolveSessionAuth({ claims: { atm: 9, amr: ['pwd'] }, row, nowSeconds: 50 }),
      { authTime: 9, amr: ['pwd'] },
    );
    assert.deepEqual(resolveSessionAuth({ claims: { iat: 7 }, row, nowSeconds: 50 }), {
      authTime: 1000,
      amr: ['sms'],
    });
    assert.deepEqual(resolveSessionAuth({ claims: { iat: 7 }, nowSeconds: 50 }), {
      authTime: 7,
      amr: [],
    });
    assert.deepEqual(resolveSessionAuth({ nowSeconds: 50 }), { authTime: 50, amr: [] });
  });
});

describe('toRfc8176Amr', () => {
  it('maps internal methods to RFC 8176 values', () => {
    assert.deepEqual(toRfc8176Amr(['pwd', 'otp', 'mfa', 'sms', 'bio', 'wallet']), [
      'pwd',
      'otp',
      'mfa',
      'sms',
      'user',
      'swk',
    ]);
  });

  it('uses private values where nothing is registered, dedupes and drops unknowns', () => {
    assert.deepEqual(toRfc8176Amr(['link', 'oauth', 'pwd', 'pwd', 'x']), [
      'link',
      'fed',
      'pwd',
    ]);
    assert.deepEqual(toRfc8176Amr(null), []);
  });
});

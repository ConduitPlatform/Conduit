import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TokenType } from '../constants/TokenType.js';
import {
  defaultTokenExpiry,
  EMAIL_INVITE_TTL_MS,
  isTokenExpired,
  TOKEN_TTL_MS,
  tokenTtlMs,
} from './tokenExpiry.js';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const now = Date.parse('2026-01-10T12:00:00Z');

describe('token lifetimes', () => {
  it('covers every token type', () => {
    for (const type of Object.values(TokenType)) {
      assert.ok(type in TOKEN_TTL_MS, `${type} has no entry`);
    }
  });

  it('uses the documented lifetimes', () => {
    assert.equal(TOKEN_TTL_MS[TokenType.PASSWORD_RESET_TOKEN], HOUR);
    assert.equal(TOKEN_TTL_MS[TokenType.VERIFICATION_TOKEN], 24 * HOUR);
    assert.equal(TOKEN_TTL_MS[TokenType.CHANGE_EMAIL_TOKEN], HOUR);
    assert.equal(TOKEN_TTL_MS[TokenType.TWO_FA_CHANGE_PASSWORD_TOKEN], 10 * MINUTE);
    assert.equal(TOKEN_TTL_MS[TokenType.LOGIN_WITH_PHONE_NUMBER_TOKEN], 10 * MINUTE);
    assert.equal(TOKEN_TTL_MS[TokenType.REGISTER_WITH_PHONE_NUMBER_TOKEN], 10 * MINUTE);
    assert.equal(TOKEN_TTL_MS[TokenType.VERIFY_PHONE_NUMBER_TOKEN], 10 * MINUTE);
    assert.equal(TOKEN_TTL_MS[TokenType.PHONE_TWO_FA_VERIFICATION_TOKEN], 10 * MINUTE);
    assert.equal(TOKEN_TTL_MS[TokenType.AUTHENTICATOR_VERIFICATION_TOKEN], 10 * MINUTE);
    assert.equal(TOKEN_TTL_MS[TokenType.LOGIN_BIOMETRICS_TOKEN], 10 * MINUTE);
    assert.equal(TOKEN_TTL_MS[TokenType.REGISTER_BIOMETRICS_TOKEN], 10 * MINUTE);
    assert.equal(TOKEN_TTL_MS[TokenType.STATE_TOKEN], 10 * MINUTE);
    assert.equal(TOKEN_TTL_MS[TokenType.REALM_LINK_PROOF], 10 * MINUTE);
    assert.equal(TOKEN_TTL_MS[TokenType.MAGIC_LINK], null);
  });

  it('gives invites a lifetime only when they are bound to an email', () => {
    assert.equal(
      tokenTtlMs(TokenType.TEAM_INVITE_TOKEN, { email: 'a@b.c' }),
      EMAIL_INVITE_TTL_MS,
    );
    assert.equal(EMAIL_INVITE_TTL_MS, 7 * 24 * HOUR);
    assert.equal(tokenTtlMs(TokenType.TEAM_INVITE_TOKEN, { teamId: 't' }), null);
    assert.equal(tokenTtlMs(TokenType.TEAM_INVITE_TOKEN, undefined), null);
  });

  it('has no lifetime for unknown types', () => {
    assert.equal(tokenTtlMs('SOMETHING_ELSE'), null);
    assert.equal(tokenTtlMs('toString'), null);
    assert.equal(tokenTtlMs(undefined), null);
  });
});

describe('defaultTokenExpiry', () => {
  it('adds the lifetime to now', () => {
    assert.deepEqual(
      defaultTokenExpiry({ tokenType: TokenType.PASSWORD_RESET_TOKEN }, now),
      new Date(now + HOUR),
    );
  });

  it('is null for tokens without a default lifetime', () => {
    assert.equal(defaultTokenExpiry({ tokenType: TokenType.MAGIC_LINK }, now), null);
    assert.equal(
      defaultTokenExpiry({ tokenType: TokenType.TEAM_INVITE_TOKEN, data: {} }, now),
      null,
    );
  });
});

describe('isTokenExpired', () => {
  it('uses expiresAt when it is set', () => {
    const base = { tokenType: TokenType.PASSWORD_RESET_TOKEN };
    assert.equal(isTokenExpired({ ...base, expiresAt: new Date(now - 1) }, now), true);
    assert.equal(isTokenExpired({ ...base, expiresAt: new Date(now) }, now), true);
    assert.equal(isTokenExpired({ ...base, expiresAt: new Date(now + 1) }, now), false);
    assert.equal(
      isTokenExpired({ ...base, expiresAt: new Date(now + 1).toISOString() }, now),
      false,
    );
  });

  it('expires legacy rows by createdAt plus the lifetime', () => {
    const base = { tokenType: TokenType.PASSWORD_RESET_TOKEN };
    assert.equal(
      isTokenExpired({ ...base, createdAt: new Date(now - HOUR - 1) }, now),
      true,
    );
    assert.equal(
      isTokenExpired({ ...base, createdAt: new Date(now - HOUR + 1000) }, now),
      false,
    );
    assert.equal(
      isTokenExpired(
        { ...base, expiresAt: null, createdAt: new Date(now - 2 * HOUR) },
        now,
      ),
      true,
    );
  });

  it('never expires tokens without a lifetime', () => {
    const old = new Date(now - 365 * 24 * HOUR);
    assert.equal(
      isTokenExpired({ tokenType: TokenType.MAGIC_LINK, createdAt: old }, now),
      false,
    );
    assert.equal(
      isTokenExpired(
        { tokenType: TokenType.TEAM_INVITE_TOKEN, data: {}, createdAt: old },
        now,
      ),
      false,
    );
    assert.equal(
      isTokenExpired(
        {
          tokenType: TokenType.TEAM_INVITE_TOKEN,
          data: { email: 'a@b.c' },
          createdAt: old,
        },
        now,
      ),
      true,
    );
  });

  it('is false when nothing tells its age', () => {
    assert.equal(
      isTokenExpired({ tokenType: TokenType.PASSWORD_RESET_TOKEN }, now),
      false,
    );
  });
});

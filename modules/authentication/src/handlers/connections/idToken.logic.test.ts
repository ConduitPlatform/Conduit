import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { remoteIdentityFrom, verifyIdToken } from './idToken.logic.js';

const ISSUER = 'https://b.example/hook/authentication/oidc/acme';
const CLIENT = 'client-1';
const NONCE = 'nonce-1';
let privateKey: CryptoKey;
let keys: ReturnType<typeof createLocalJWKSet>;
let otherPrivateKey: CryptoKey;

async function sign(
  claims: Record<string, unknown>,
  options: {
    key?: CryptoKey;
    alg?: string;
    iss?: string;
    aud?: string | string[];
    exp?: string;
  } = {},
) {
  const jwt = new SignJWT({ nonce: NONCE, ...claims })
    .setProtectedHeader({ alg: options.alg ?? 'RS256', kid: 'k1' })
    .setIssuer(options.iss ?? ISSUER)
    .setAudience(options.aud ?? CLIENT)
    .setIssuedAt()
    .setExpirationTime(options.exp ?? '5m');
  if (claims.sub === undefined) jwt.setSubject('user-1');
  return jwt.sign(options.key ?? privateKey);
}

const verify = (token: string, overrides: Record<string, unknown> = {}) =>
  verifyIdToken(token, {
    keys,
    issuer: ISSUER,
    clientId: CLIENT,
    nonce: NONCE,
    algorithms: ['RS256'],
    ...overrides,
  });

before(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  otherPrivateKey = (await generateKeyPair('RS256')).privateKey;
  const jwk: JWK = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256' };
  keys = createLocalJWKSet({ keys: [jwk] });
});

describe('verifyIdToken', () => {
  it('accepts a valid token', async () => {
    const claims = await verify(await sign({ email: 'a@b.co' }));
    assert.equal(claims.sub, 'user-1');
    assert.equal(claims.email, 'a@b.co');
  });

  it('rejects a wrong issuer, audience, nonce or expiry', async () => {
    await assert.rejects(verify(await sign({}, { iss: 'https://evil.example' })));
    await assert.rejects(verify(await sign({}, { aud: 'someone-else' })));
    await assert.rejects(verify(await sign({ nonce: 'other' })), /nonce/);
    await assert.rejects(verify(await sign({}, { exp: '-5m' })));
  });

  it('rejects a token signed by another key', async () => {
    await assert.rejects(verify(await sign({}, { key: otherPrivateKey })));
  });

  it('rejects algorithms outside the allowed list', async () => {
    await assert.rejects(verify(await sign({}), { algorithms: ['ES256'] }));
  });

  it('rejects a token without a subject', async () => {
    const jwt = await new SignJWT({ nonce: NONCE })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setAudience(CLIENT)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
    await assert.rejects(verify(jwt));
  });

  it('requires azp to be this client for multiple audiences', async () => {
    await assert.rejects(verify(await sign({}, { aud: [CLIENT, 'other'] })), /azp/);
    await assert.doesNotReject(
      verify(await sign({ azp: CLIENT }, { aud: [CLIENT, 'other'] })),
    );
  });
});

describe('remoteIdentityFrom', () => {
  it('reads email and verification from the id_token', () => {
    assert.deepEqual(
      remoteIdentityFrom({ sub: 's', email: ' a@b.co ', email_verified: true }),
      { sub: 's', email: 'a@b.co', emailVerified: true },
    );
  });

  it('counts only a boolean true as verified', () => {
    for (const value of ['true', 1, undefined, false]) {
      assert.equal(
        remoteIdentityFrom({ sub: 's', email: 'a@b.co', email_verified: value })
          .emailVerified,
        false,
      );
    }
  });

  it('lowercases the email', () => {
    assert.equal(
      remoteIdentityFrom({ sub: 's', email: ' Mixed@B.Co ', email_verified: true }).email,
      'mixed@b.co',
    );
    assert.equal(
      remoteIdentityFrom({ sub: 's' }, { sub: 's', email: 'U@B.co' }).email,
      'u@b.co',
    );
  });

  it('takes email from userinfo for the same subject only', () => {
    assert.equal(
      remoteIdentityFrom(
        { sub: 's' },
        { sub: 's', email: 'u@b.co', email_verified: true },
      ).emailVerified,
      true,
    );
    const other = remoteIdentityFrom(
      { sub: 's' },
      { sub: 'someone-else', email: 'u@b.co', email_verified: true },
    );
    assert.equal(other.email, undefined);
    assert.equal(other.emailVerified, false);
  });

  it('does not mix a token email with userinfo verification', () => {
    const identity = remoteIdentityFrom(
      { sub: 's', email: 'a@b.co' },
      { sub: 's', email: 'a@b.co', email_verified: true },
    );
    assert.equal(identity.emailVerified, false);
  });

  it('has no email without one', () => {
    assert.deepEqual(remoteIdentityFrom({ sub: 's' }), {
      sub: 's',
      emailVerified: false,
    });
  });
});

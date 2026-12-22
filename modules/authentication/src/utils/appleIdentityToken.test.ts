import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import jwksRsa from 'jwks-rsa';
import { getConduitCode } from '@conduitplatform/grpc-sdk';
import { errors } from '../errors.js';
import { verifyAppleIdentityToken } from './appleIdentityToken.js';
import { resolveAppleSigningKey } from './appleSigningKey.js';

function rsaKeyPair() {
  return crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

function ecKeyPair() {
  return crypto.generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

function appleClaims(aud: string) {
  return {
    iss: 'https://appleid.apple.com',
    aud,
    sub: 'apple-user',
    exp: Math.floor(Date.now() / 1000) + 3600,
  };
}

function appleToken(
  privateKey: string,
  aud: string,
  claims: jwt.JwtPayload = {},
  options: jwt.SignOptions = {},
) {
  return jwt.sign({ ...appleClaims(aud), ...claims }, privateKey, {
    algorithm: 'RS256',
    ...options,
  });
}

// jsonwebtoken refuses to use a PEM as an HMAC secret, so sign by hand
function hs256Token(secret: string, aud: string) {
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const data = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(appleClaims(aud))}`;
  const signature = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${signature}`;
}

function assertInvalid(publicKey: string, token: string) {
  assert.throws(
    () => verifyAppleIdentityToken(publicKey, token, 'com.example.app'),
    (err: unknown) => getConduitCode(err) === errors.APPLE_TOKEN_INVALID.conduitCode,
  );
}

describe('verifyAppleIdentityToken', () => {
  it('rejects an HS256 token signed with the RSA public key', () => {
    const { publicKey } = rsaKeyPair();
    assertInvalid(publicKey, hs256Token(publicKey, 'com.example.app'));
  });

  it('rejects an ES256 token even when its own EC key verifies it', () => {
    const { publicKey, privateKey } = ecKeyPair();
    const token = appleToken(privateKey, 'com.example.app', {}, { algorithm: 'ES256' });
    assertInvalid(publicKey, token);
  });

  it('accepts an RS256 token whose aud matches the resolved OAuth clientId', () => {
    const { publicKey, privateKey } = rsaKeyPair();
    const token = appleToken(privateKey, 'com.example.secondary');
    const payload = verifyAppleIdentityToken(publicKey, token, 'com.example.secondary');
    assert.equal(payload.sub, 'apple-user');
    assert.equal(payload.aud, 'com.example.secondary');
  });

  it('accepts an RS256 token verified with a key resolved from a JWKS', async () => {
    const { publicKey, privateKey } = rsaKeyPair();
    const jwk = crypto.createPublicKey(publicKey).export({ format: 'jwk' });
    const client = jwksRsa({
      jwksUri: 'https://appleid.apple.com/auth/keys',
      getKeysInterceptor: async () => [
        { ...jwk, kid: 'apple-kid', alg: 'RS256', use: 'sig' },
      ],
    });
    const token = appleToken(privateKey, 'com.example.app', {}, { keyid: 'apple-kid' });
    const resolvedKey = await resolveAppleSigningKey(token, kid =>
      client.getSigningKey(kid),
    );
    const payload = verifyAppleIdentityToken(resolvedKey, token, 'com.example.app');
    assert.equal(payload.sub, 'apple-user');
  });

  it('rejects an RS256 token whose aud is not the resolved clientId', () => {
    const { publicKey, privateKey } = rsaKeyPair();
    assertInvalid(publicKey, appleToken(privateKey, 'com.example.attacker'));
  });

  it('rejects an RS256 token from another issuer', () => {
    const { publicKey, privateKey } = rsaKeyPair();
    const token = appleToken(privateKey, 'com.example.app', {
      iss: 'https://attacker.example.com',
    });
    assertInvalid(publicKey, token);
  });

  it('rejects an expired RS256 token', () => {
    const { publicKey, privateKey } = rsaKeyPair();
    const token = appleToken(privateKey, 'com.example.app', {
      exp: Math.floor(Date.now() / 1000) - 60,
    });
    assertInvalid(publicKey, token);
  });
});

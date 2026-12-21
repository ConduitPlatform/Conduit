import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT, generateKeyPair } from 'jose';
import { createOidcSigner, verifyJwtWithSigning } from './issuer.logic.js';
import { ensureOidcSigning, rotateOidc } from '../../utils/oidcSigningKeys.logic.js';
import { emptySigning } from '../../utils/signingKeys.logic.js';

const issuer = 'https://api.example.com/hook/authentication/oidc';
const signing = ensureOidcSigning(emptySigning());
const NOW = 1_800_000_000_000;

async function mint(
  s = signing,
  opts: { typ?: string; audience?: string; iss?: string; expiresInSeconds?: number } = {},
) {
  const signer = createOidcSigner(s)!;
  return signer.sign(
    { client_id: 'c1' },
    {
      issuer: opts.iss ?? issuer,
      audience: opts.audience ?? 'c1',
      subject: 'u1',
      typ: opts.typ,
      expiresInSeconds: opts.expiresInSeconds ?? 600,
      issuedAt: NOW / 1000,
    },
  );
}

describe('OIDC signer and verifier', () => {
  it('has no signer without a keyset', () => {
    assert.equal(createOidcSigner(emptySigning()), null);
  });

  it('signs RS256 with the kid and the typ header', async () => {
    const token = await mint(signing, { typ: 'at+jwt' });
    const header = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString());
    assert.deepEqual(header, { alg: 'RS256', kid: signing.kid, typ: 'at+jwt' });
  });

  it('verifies issuer, audience, typ and expiry', async () => {
    const token = await mint(signing, { typ: 'at+jwt' });
    const ok = await verifyJwtWithSigning(token, signing, {
      issuer,
      audience: 'c1',
      typ: 'at+jwt',
      now: NOW + 1000,
    });
    assert.equal(ok.payload.sub, 'u1');
    const base = { now: NOW + 1000 };
    await assert.rejects(
      verifyJwtWithSigning(token, signing, { ...base, issuer: issuer + '/other' }),
    );
    await assert.rejects(
      verifyJwtWithSigning(token, signing, { ...base, issuer, audience: 'c2' }),
    );
    await assert.rejects(
      verifyJwtWithSigning(token, signing, { ...base, issuer, typ: 'JWT' }),
    );
    await assert.rejects(
      verifyJwtWithSigning(token, signing, { issuer, now: NOW + 601_000 }),
    );
  });

  it('verifies against the previous key during the overlap only', async () => {
    const old = await mint(signing);
    const rotated = rotateOidc(signing, NOW);
    await verifyJwtWithSigning(old, rotated, { issuer, now: NOW + 1000 });
    await assert.rejects(
      verifyJwtWithSigning(old, rotated, { issuer, now: NOW + 4_200_001 }),
    );
    const fresh = await mint(rotated);
    await verifyJwtWithSigning(fresh, rotated, { issuer, now: NOW + 1000 });
  });

  it('rejects other algorithms and unknown keys', async () => {
    const { privateKey } = await generateKeyPair('RS256');
    const foreign = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: signing.kid })
      .setIssuer(issuer)
      .setExpirationTime(NOW / 1000 + 600)
      .sign(privateKey);
    await assert.rejects(verifyJwtWithSigning(foreign, signing, { issuer, now: NOW }));
    const unknown = await new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: 'nope' })
      .setIssuer(issuer)
      .sign(privateKey);
    await assert.rejects(verifyJwtWithSigning(unknown, signing, { issuer, now: NOW }));
    await assert.rejects(verifyJwtWithSigning('x.y.z', signing, { issuer, now: NOW }));
  });
});

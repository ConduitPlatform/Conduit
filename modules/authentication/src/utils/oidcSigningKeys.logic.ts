import crypto from 'node:crypto';
import {
  emptySigning,
  isSigningEmpty,
  keyIdOf,
  type SigningConfig,
  type SigningKeypair,
} from './signingKeys.logic.js';

export { isSigningEmpty, previousKeyActive } from './signingKeys.logic.js';
export type { SigningConfig } from './signingKeys.logic.js';

export const OIDC_SIGNING_ALG = 'RS256';

/**
 * The previous key keeps verifying (and stays published) for the longest id/access token
 * lifetime plus the 10 minute cache of discovery and JWKS consumers.
 */
export const OIDC_JWKS_CACHE_SECONDS = 600;
export const OIDC_MAX_TOKEN_LIFETIME_SECONDS = 3600;

export function oidcOverlapMs(): number {
  return (OIDC_MAX_TOKEN_LIFETIME_SECONDS + OIDC_JWKS_CACHE_SECONDS) * 1000;
}

/** PEM-encoded RSA 2048 keypair (SPKI public, PKCS8 private) for RS256. */
export function generateOidcKeypair(): SigningKeypair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { kid: keyIdOf(publicKey), publicKey, privateKey };
}

/** Fills the current keypair when empty; a present keypair (and previous block) is kept. */
export function ensureOidcSigning(
  signing?: Partial<SigningConfig> | null,
): SigningConfig {
  const base = { ...emptySigning(), ...signing };
  if (!isSigningEmpty(base)) return base;
  return { ...base, ...generateOidcKeypair() };
}

/** Mints a new current keypair and keeps the old one published for the overlap window. */
export function rotateOidc(
  signing: Partial<SigningConfig> | null | undefined,
  now: number,
): SigningConfig {
  const current = { ...emptySigning(), ...signing };
  const next = generateOidcKeypair();
  if (isSigningEmpty(current)) return { ...emptySigning(), ...next };
  return {
    ...next,
    previousKid: current.kid,
    previousPublicKey: current.publicKey,
    previousRetiredAt: now + oidcOverlapMs(),
  };
}

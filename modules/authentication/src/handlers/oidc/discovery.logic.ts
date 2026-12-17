import { jsonResponse } from './oauthError.logic.js';
import { exportJWK, importSPKI } from 'jose';
import { OIDC_SIGNING_ALG } from '../../utils/oidcSigningKeys.logic.js';
import { previousKeyActive, type SigningConfig } from '../../utils/signingKeys.logic.js';

export const OIDC_CACHE_CONTROL = 'public, max-age=300';

// The router's own response cache (cacheControl on the route) would hide a rotated key or a
// disabled issuer for as long as the max-age, so the policy goes out as a plain header and
// is left to the relying parties and shared caches.
export function cacheableJson(body: Record<string, unknown>) {
  return jsonResponse(200, body, { 'Cache-Control': OIDC_CACHE_CONTROL });
}

export type DiscoveryInput = {
  issuer: string;
  allowedScopes: string[];
  offlineAccess: boolean;
};

export const OIDC_CLAIMS_SUPPORTED = [
  'sub',
  'iss',
  'aud',
  'exp',
  'iat',
  'auth_time',
  'nonce',
  'amr',
  'azp',
  'email',
  'email_verified',
  'membership',
];

export function buildDiscoveryDocument(input: DiscoveryInput) {
  const { issuer, offlineAccess } = input;
  const scopes = input.allowedScopes.filter(
    scope => offlineAccess || scope !== 'offline_access',
  );
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    userinfo_endpoint: `${issuer}/userinfo`,
    revocation_endpoint: `${issuer}/revoke`,
    jwks_uri: `${issuer}/jwks`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: offlineAccess
      ? ['authorization_code', 'refresh_token']
      : ['authorization_code'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: [OIDC_SIGNING_ALG],
    token_endpoint_auth_methods_supported: [
      'client_secret_basic',
      'client_secret_post',
      'none',
    ],
    revocation_endpoint_auth_methods_supported: [
      'client_secret_basic',
      'client_secret_post',
      'none',
    ],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: scopes,
    claims_supported: [...OIDC_CLAIMS_SUPPORTED],
    authorization_response_iss_parameter_supported: true,
    request_parameter_supported: false,
    request_uri_parameter_supported: false,
    claims_parameter_supported: false,
  };
}

/** The public keys that may verify tokens at `now`: the current one, then the previous one. */
export function publishedPublicKeys(
  signing: Partial<SigningConfig> | null | undefined,
  now: number,
): { kid: string; publicKey: string }[] {
  const keys: { kid: string; publicKey: string }[] = [];
  if (signing?.kid && signing.publicKey) {
    keys.push({ kid: signing.kid, publicKey: signing.publicKey });
  }
  if (
    signing?.previousKid &&
    signing.previousPublicKey &&
    previousKeyActive(signing, now)
  ) {
    keys.push({ kid: signing.previousKid, publicKey: signing.previousPublicKey });
  }
  return keys;
}

export async function buildJwks(
  signing: Partial<SigningConfig> | null | undefined,
  now: number,
) {
  const keys = await Promise.all(
    publishedPublicKeys(signing, now).map(async ({ kid, publicKey }) => {
      const jwk = await exportJWK(
        await importSPKI(publicKey, OIDC_SIGNING_ALG, { extractable: true }),
      );
      return { ...jwk, kid, alg: OIDC_SIGNING_ALG, use: 'sig' };
    }),
  );
  return { keys };
}

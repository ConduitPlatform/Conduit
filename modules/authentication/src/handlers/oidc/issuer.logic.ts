import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { jwtVerify, SignJWT, type JWTPayload, type JWTVerifyResult } from 'jose';
import { OIDC_SIGNING_ALG } from '../../utils/oidcSigningKeys.logic.js';
import { isSigningEmpty, type SigningConfig } from '../../utils/signingKeys.logic.js';
import { publishedPublicKeys } from './discovery.logic.js';

export type OidcSignOptions = {
  /** JWT `typ` header, e.g. `at+jwt` for access tokens; defaults to `JWT` */
  typ?: string;
  issuer: string;
  audience?: string | string[];
  subject?: string;
  expiresInSeconds: number;
  /** seconds since epoch; defaults to now */
  issuedAt?: number;
};

export type OidcSigner = {
  kid: string;
  alg: typeof OIDC_SIGNING_ALG;
  privateKey: KeyObject;
  sign: (claims: JWTPayload, options: OidcSignOptions) => Promise<string>;
};

const privateKeys = new Map<string, KeyObject>();
const publicKeys = new Map<string, KeyObject>();

function cached(cache: Map<string, KeyObject>, pem: string, make: () => KeyObject) {
  let key = cache.get(pem);
  if (!key) {
    key = make();
    if (cache.size > 16) cache.clear();
    cache.set(pem, key);
  }
  return key;
}

/** The signer of the current key, or null when the keyset does not exist yet. */
export function createOidcSigner(
  signing: Partial<SigningConfig> | null | undefined,
): OidcSigner | null {
  if (isSigningEmpty(signing)) return null;
  const kid = signing!.kid!;
  const privateKey = cached(privateKeys, signing!.privateKey!, () =>
    createPrivateKey(signing!.privateKey!),
  );
  return {
    kid,
    alg: OIDC_SIGNING_ALG,
    privateKey,
    sign: (claims, options) => {
      const jwt = new SignJWT(claims)
        .setProtectedHeader({ alg: OIDC_SIGNING_ALG, kid, typ: options.typ ?? 'JWT' })
        .setIssuer(options.issuer)
        .setIssuedAt(options.issuedAt)
        .setExpirationTime(
          (options.issuedAt ?? Math.floor(Date.now() / 1000)) + options.expiresInSeconds,
        );
      if (options.audience !== undefined) jwt.setAudience(options.audience);
      if (options.subject !== undefined) jwt.setSubject(options.subject);
      return jwt.sign(privateKey);
    },
  };
}

export type OidcVerifyOptions = {
  issuer: string;
  audience?: string | string[];
  /** required `typ` header (case-insensitive), e.g. `at+jwt` */
  typ?: string;
  /** ms epoch, defaults to now */
  now?: number;
};

/**
 * Verifies an RS256 token against the current key and, within its overlap window, the
 * previous one. Throws the jose error (JWTExpired, JWTClaimValidationFailed...) on failure.
 */
export async function verifyJwtWithSigning(
  token: string,
  signing: Partial<SigningConfig> | null | undefined,
  options: OidcVerifyOptions,
): Promise<JWTVerifyResult> {
  const now = options.now ?? Date.now();
  const keys = publishedPublicKeys(signing, now);
  return jwtVerify(
    token,
    async header => {
      const found = keys.find(key => key.kid === header.kid);
      if (!found) throw new Error('Unknown signing key');
      return cached(publicKeys, found.publicKey, () => createPublicKey(found.publicKey));
    },
    {
      algorithms: [OIDC_SIGNING_ALG],
      issuer: options.issuer,
      audience: options.audience,
      typ: options.typ,
      currentDate: new Date(now),
    },
  );
}

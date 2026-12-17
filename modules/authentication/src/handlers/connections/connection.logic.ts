import { RESERVED_OIDC_SLUGS, canonicalHostUrl } from '../../utils/oauthServer.logic.js';
import { REALM_OAUTH_PROVIDERS, REALM_SLUG_PATTERN } from '../../utils/realm.logic.js';

/*
 * Pure rules of OAuth connections: slugs, scopes, URLs, and the decision table that maps a
 * remote identity to a local user. IO lives in ./conduitOAuth.ts and ./connectionStore.ts.
 */

/** Other path segments and names a connection slug must not shadow. */
const RESERVED_SLUGS: readonly string[] = [
  ...REALM_OAUTH_PROVIDERS,
  ...RESERVED_OIDC_SLUGS,
  'local',
  'username',
  'magiclink',
  'magic-link',
  'phone',
  'metamask',
  'biometric',
  'conduit',
  'oidc',
  'global',
  'native',
];

/** Why a slug is refused, or null when it is acceptable (realm slug pattern). */
export function connectionSlugError(slug: unknown): string | null {
  if (typeof slug !== 'string' || !REALM_SLUG_PATTERN.test(slug)) {
    return `slug must match ${REALM_SLUG_PATTERN.source}`;
  }
  if (RESERVED_SLUGS.includes(slug)) return `slug "${slug}" is reserved`;
  return null;
}

export const DEFAULT_CONNECTION_SCOPES = ['openid', 'email', 'profile'];

/** Validates a scope list: tokens without spaces, `openid` always present. */
export function normalizeScopes(value: unknown): string[] | string {
  if (!Array.isArray(value) || value.length === 0) return 'scopes must be a list';
  const scopes: string[] = [];
  for (const scope of value) {
    if (typeof scope !== 'string' || !/^[\x21\x23-\x5b\x5d-\x7e]+$/.test(scope)) {
      return 'scopes must be OAuth scope tokens';
    }
    if (!scopes.includes(scope)) scopes.push(scope);
  }
  if (!scopes.includes('openid')) scopes.unshift('openid');
  return scopes;
}

/** `<hostUrl>/hook/authentication/conduit/<slug>`: the redirect URI registered at the issuer. */
export function connectionCallbackUrl(hostUrl: unknown, slug: string): string {
  return `${canonicalHostUrl(hostUrl)}/hook/authentication/conduit/${slug}`;
}

export type AuthorizeParams = {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  scopes: string[];
  state: string;
  nonce: string;
  codeChallenge: string;
};

export function buildAuthorizeUrl(params: AuthorizeParams): string {
  const url = new URL(params.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('scope', params.scopes.join(' '));
  url.searchParams.set('state', params.state);
  url.searchParams.set('nonce', params.nonce);
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

/**
 * RFC 9207: a response `iss` must equal the connection's issuer. It is required when the
 * provider advertises authorization_response_iss_parameter_supported.
 */
export function issuerParamValid(
  iss: unknown,
  issuer: string,
  discovery: { authorization_response_iss_parameter_supported?: boolean },
): boolean {
  if (iss === undefined || iss === null || iss === '') {
    return discovery.authorization_response_iss_parameter_supported !== true;
  }
  return iss === issuer;
}

/** The account linking setting that applies: the realm's override, else the connection's. */
export function effectiveAccountLinking(
  connection: { accountLinking: boolean },
  realmEntry: { accountLinking?: boolean | null } | null | undefined,
): boolean {
  return typeof realmEntry?.accountLinking === 'boolean'
    ? realmEntry.accountLinking
    : connection.accountLinking === true;
}

export type UserResolutionInput = {
  /** An ExternalIdentity exists for (connection, sub). */
  identityExists: boolean;
  email?: string;
  /** The remote said `email_verified: true`. */
  emailVerified: boolean;
  trustEmail: boolean;
  /** Connection setting after the realm override (see effectiveAccountLinking). */
  accountLinking: boolean;
  /** The local user already holding the email at the request realm, if any. */
  emailHolder: { active: boolean; isVerified: boolean } | null;
};

export type UserResolutionError =
  'USER_BLOCKED' | 'OAUTH_ACCOUNT_LINKING_DISABLED' | 'OAUTH_LINK_UNVERIFIED_ACCOUNT';

export type UserResolution =
  | { action: 'identity' }
  | { action: 'link' }
  | { action: 'register'; isVerified: boolean; storeEmail: boolean }
  | { action: 'reject'; error: UserResolutionError };

/**
 * Which local user a remote identity signs in as:
 *  - a linked identity always wins;
 *  - an existing account holding the remote email is linked only when the connection is
 *    trusted, account linking is on, the remote verified the email and the local account
 *    is verified and active; otherwise the login is refused (a second account with the
 *    same email is never created);
 *  - otherwise a new user is registered. The email lands on the user (and counts as
 *    verified) only when the connection is trusted and the remote verified it: an
 *    untrusted issuer must not mint accounts holding an address it cannot vouch for, or
 *    a later built-in provider login with that address would link to it.
 */
export function decideUserResolution(input: UserResolutionInput): UserResolution {
  if (input.identityExists) return { action: 'identity' };
  if (!input.email || !input.emailHolder) {
    const trusted = Boolean(input.email) && input.trustEmail && input.emailVerified;
    return { action: 'register', isVerified: trusted, storeEmail: trusted };
  }
  if (!input.emailHolder.active) return { action: 'reject', error: 'USER_BLOCKED' };
  if (!(input.trustEmail && input.accountLinking && input.emailVerified)) {
    return { action: 'reject', error: 'OAUTH_ACCOUNT_LINKING_DISABLED' };
  }
  if (input.emailHolder.isVerified !== true) {
    return { action: 'reject', error: 'OAUTH_LINK_UNVERIFIED_ACCOUNT' };
  }
  return { action: 'link' };
}

/** What is kept of a remote identity besides `sub` and `email`. */
export function identityData(identity: {
  name?: string;
  picture?: string;
  emailVerified: boolean;
}): Record<string, unknown> {
  return {
    ...(identity.name ? { name: identity.name } : {}),
    ...(identity.picture ? { picture: identity.picture } : {}),
    emailVerified: identity.emailVerified,
  };
}

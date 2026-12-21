import { OIDC_BASE_PATH } from '../../utils/oauthServer.logic.js';
import { REALM_SLUG_PATTERN } from '../../utils/realm.logic.js';
import { OutboundUrlError, validateOutboundUrl } from './ssrf.logic.js';

/*
 * Pure parts of OIDC discovery for connections: issuer normalization, validation of the
 * discovery document, and what the admin "discover" route reports.
 */

/** The subset of the discovery document a connection uses (stored on the connection). */
export type DiscoveryDocument = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  scopes_supported?: string[];
  token_endpoint_auth_methods_supported?: string[];
  id_token_signing_alg_values_supported?: string[];
  authorization_response_iss_parameter_supported?: boolean;
};

export class DiscoveryError extends Error {}

/** The configured issuer: trimmed, nothing else changes (a trailing slash is significant). */
export function normalizeIssuerInput(input: string): string {
  return input.trim();
}

/** The issuer without one trailing slash, as discovery URLs are built from it. */
export function issuerBase(issuer: string): string {
  return issuer.endsWith('/') ? issuer.slice(0, -1) : issuer;
}

export function discoveryUrlFor(issuerUrl: string): string {
  return `${issuerBase(issuerUrl)}/.well-known/openid-configuration`;
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(entry => typeof entry === 'string');
}

function endpoint(
  raw: Record<string, unknown>,
  key: string,
  options: { allowPrivateHosts: boolean },
  required: boolean,
): string | undefined {
  const value = raw[key];
  if (value === undefined || value === null) {
    if (required) throw new DiscoveryError(`discovery document has no ${key}`);
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new DiscoveryError(`${key} must be a string`);
  }
  try {
    validateOutboundUrl(value, options);
  } catch (e) {
    if (e instanceof OutboundUrlError) {
      throw new DiscoveryError(`${key} is not acceptable: ${e.message}`);
    }
    throw e;
  }
  return value;
}

/**
 * Validates a discovery response for the configured issuer: the `issuer` must equal it
 * (a trailing slash may differ; the reported form is kept and is what `iss` is compared to), the endpoints must be acceptable outbound URLs, and the provider must be able
 * to do what the client always does (authorization code with S256 PKCE).
 */
export function parseDiscoveryDocument(
  raw: unknown,
  issuerUrl: string,
  options: { allowPrivateHosts: boolean },
): DiscoveryDocument {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DiscoveryError('discovery response is not a JSON object');
  }
  const doc = raw as Record<string, unknown>;
  if (
    typeof doc.issuer !== 'string' ||
    issuerBase(doc.issuer) !== issuerBase(issuerUrl)
  ) {
    throw new DiscoveryError('discovery issuer does not match the configured issuer');
  }
  const responseTypes = doc.response_types_supported;
  if (responseTypes !== undefined) {
    if (!isStringList(responseTypes) || !responseTypes.includes('code')) {
      throw new DiscoveryError('the provider does not support the code response type');
    }
  }
  const challengeMethods = doc.code_challenge_methods_supported;
  if (challengeMethods !== undefined) {
    if (!isStringList(challengeMethods) || !challengeMethods.includes('S256')) {
      throw new DiscoveryError('the provider does not support PKCE S256');
    }
  }
  const parsed: DiscoveryDocument = {
    issuer: doc.issuer,
    authorization_endpoint: endpoint(doc, 'authorization_endpoint', options, true)!,
    token_endpoint: endpoint(doc, 'token_endpoint', options, true)!,
    jwks_uri: endpoint(doc, 'jwks_uri', options, true)!,
  };
  const userinfo = endpoint(doc, 'userinfo_endpoint', options, false);
  if (userinfo) parsed.userinfo_endpoint = userinfo;
  for (const key of [
    'scopes_supported',
    'token_endpoint_auth_methods_supported',
    'id_token_signing_alg_values_supported',
  ] as const) {
    if (doc[key] === undefined) continue;
    if (!isStringList(doc[key])) throw new DiscoveryError(`${key} must be a string list`);
    parsed[key] = doc[key] as string[];
  }
  if (typeof doc.authorization_response_iss_parameter_supported === 'boolean') {
    parsed.authorization_response_iss_parameter_supported =
      doc.authorization_response_iss_parameter_supported;
  }
  return parsed;
}

/**
 * The realm slug of a Conduit issuer (`<host>/hook/authentication/oidc/<slug>`), or null
 * for the global issuer (`<host>/hook/authentication/oidc`) and any other issuer.
 */
export function realmSlugFromIssuer(issuer: string): string | null {
  let pathname: string;
  try {
    pathname = new URL(issuer).pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
  const index = pathname.lastIndexOf(`${OIDC_BASE_PATH}/`);
  if (index === -1) return null;
  const slug = pathname.slice(index + OIDC_BASE_PATH.length + 1);
  return REALM_SLUG_PATTERN.test(slug) ? slug : null;
}

/** Response of the admin discover route. */
export function toDiscoverResult(doc: DiscoveryDocument) {
  return {
    issuer: doc.issuer,
    realm: realmSlugFromIssuer(doc.issuer),
    authorizationEndpoint: doc.authorization_endpoint,
    tokenEndpoint: doc.token_endpoint,
    ...(doc.userinfo_endpoint ? { userinfoEndpoint: doc.userinfo_endpoint } : {}),
    jwksUri: doc.jwks_uri,
    ...(doc.scopes_supported ? { scopesSupported: doc.scopes_supported } : {}),
  };
}

/** Whether a cached discovery document is still fresh. */
export const DISCOVERY_TTL_MS = 60 * 60 * 1000;

export function isDiscoveryFresh(
  fetchedAt: Date | string | number | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!fetchedAt) return false;
  const at = new Date(fetchedAt).getTime();
  return Number.isFinite(at) && now - at < DISCOVERY_TTL_MS && now >= at;
}

/**
 * Token endpoint client authentication: client_secret_basic when the provider supports it
 * (or does not say, the OIDC default), else client_secret_post.
 */
export function pickTokenAuthMethod(
  supported: readonly string[] | undefined,
): 'client_secret_basic' | 'client_secret_post' {
  if (!supported || supported.length === 0) return 'client_secret_basic';
  if (supported.includes('client_secret_basic')) return 'client_secret_basic';
  if (supported.includes('client_secret_post')) return 'client_secret_post';
  throw new DiscoveryError('the provider supports no client secret authentication');
}

/** The algorithms an id_token may be signed with: the advertised ones, else RS256. */
export function allowedIdTokenAlgs(supported: readonly string[] | undefined): string[] {
  const asymmetric = (supported ?? []).filter(
    alg => /^(RS|PS|ES)\d+$/.test(alg) || alg === 'EdDSA',
  );
  return asymmetric.length > 0 ? asymmetric : ['RS256'];
}

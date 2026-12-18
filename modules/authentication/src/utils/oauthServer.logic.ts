import {
  oauthRateLimitsError,
  pickOAuthRateLimitsPatch,
} from './oauthRateLimits.logic.js';

export const OAUTH_SERVER_SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
] as const;
export const CONSENT_MODES = ['always', 'once', 'skipFirstParty'] as const;
export type ConsentMode = (typeof CONSENT_MODES)[number];

export const ACCESS_TOKEN_LIFETIME_MIN = 60;
export const ACCESS_TOKEN_LIFETIME_MAX = 3600;
export const OIDC_BASE_PATH = '/hook/authentication/oidc';

/** Settings shared by the global module config and the realm settings. */
export type OAuthServerSettings = {
  enabled: boolean;
  /** server-set on first enable and never changed afterwards */
  issuer: string;
  loginUrl: string;
  consentMode: ConsentMode;
  allowedScopes: string[];
  /** seconds, also the id token lifetime */
  accessTokenLifetime: number;
  /** seconds, absolute grant lifetime */
  refreshTokenLifetime: number;
  offlineAccess: boolean;
  /** realm only */
  allowGuests: boolean;
};

export type OAuthServerPatch = Partial<Omit<OAuthServerSettings, 'issuer'>>;

export function defaultOAuthServerSettings(): OAuthServerSettings {
  return {
    enabled: false,
    issuer: '',
    loginUrl: '',
    consentMode: 'once',
    allowedScopes: [...OAUTH_SERVER_SCOPES],
    accessTokenLifetime: 600,
    refreshTokenLifetime: 2_592_000,
    offlineAccess: true,
    allowGuests: false,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Stored or configured settings with every field present. Missing or malformed fields take
 * their default; SQL stores empty primitive arrays as `['']`, which is dropped.
 */
export function oauthServerSettingsOf(stored: unknown): OAuthServerSettings {
  const defaults = defaultOAuthServerSettings();
  if (!isRecord(stored)) return defaults;
  const str = (v: unknown, d: string) => (typeof v === 'string' ? v : d);
  const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
  const num = (v: unknown, d: number) =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : d;
  const scopes = Array.isArray(stored.allowedScopes)
    ? stored.allowedScopes.filter((s): s is string => typeof s === 'string' && s !== '')
    : defaults.allowedScopes;
  return {
    enabled: stored.enabled === true,
    issuer: str(stored.issuer, ''),
    loginUrl: str(stored.loginUrl, ''),
    consentMode: (CONSENT_MODES as readonly unknown[]).includes(stored.consentMode)
      ? (stored.consentMode as ConsentMode)
      : defaults.consentMode,
    allowedScopes: scopes,
    accessTokenLifetime: num(stored.accessTokenLifetime, defaults.accessTokenLifetime),
    refreshTokenLifetime: num(stored.refreshTokenLifetime, defaults.refreshTokenLifetime),
    offlineAccess: bool(stored.offlineAccess, defaults.offlineAccess),
    allowGuests: bool(stored.allowGuests, defaults.allowGuests),
  };
}

/** The router hostUrl in its one canonical form: no trailing slash. */
export function canonicalHostUrl(hostUrl: unknown): string {
  return typeof hostUrl === 'string' ? hostUrl.trim().replace(/\/+$/, '') : '';
}

export function globalIssuer(hostUrl: unknown): string {
  return `${canonicalHostUrl(hostUrl)}${OIDC_BASE_PATH}`;
}

export function realmIssuer(hostUrl: unknown, slug: string): string {
  return `${globalIssuer(hostUrl)}/${slug}`;
}

/**
 * Slugs that would collide with the global OIDC endpoints (`/oidc/<endpoint>`), reserved
 * next to `global`.
 */
export const RESERVED_OIDC_SLUGS: readonly string[] = [
  'well-known',
  'jwks',
  'authorize',
  'token',
  'userinfo',
  'revoke',
  'resume',
];

export function isReservedOidcSlug(slug: string): boolean {
  return RESERVED_OIDC_SLUGS.includes(slug);
}

/** Whether the router hostUrl points at this machine (the router's default is localhost). */
export function isLoopbackHostUrl(hostUrl: unknown): boolean {
  let host: string;
  try {
    host = new URL(canonicalHostUrl(hostUrl)).hostname.toLowerCase();
  } catch {
    return false;
  }
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '0.0.0.0' ||
    host === '[::1]' ||
    host === '[::]' ||
    /^127(\.\d{1,3}){3}$/.test(host)
  );
}

/**
 * The issuer is frozen from the hostUrl: production must not freeze a loopback one
 * (the router defaults to localhost). Development may.
 */
export function issuerHostUrlError(hostUrl: unknown): string | null {
  if (canonicalHostUrl(hostUrl) === '') {
    return 'The router hostUrl must be configured to enable the OAuth server';
  }
  if (process.env.NODE_ENV === 'production' && isLoopbackHostUrl(hostUrl)) {
    return 'The router hostUrl must be a public URL (not localhost) to enable the OAuth server in production';
  }
  return null;
}

/** The loginUrl must be https, or http for a loopback host. Returns an error or null. */
export function loginUrlError(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'loginUrl must be an absolute URL';
  }
  if (url.hash) return 'loginUrl must not contain a fragment';
  if (url.protocol === 'https:') return null;
  const loopback =
    url.hostname === 'localhost' ||
    url.hostname === '127.0.0.1' ||
    url.hostname === '[::1]' ||
    url.hostname.endsWith('.localhost');
  if (url.protocol === 'http:' && loopback) return null;
  return 'loginUrl must use https (http is allowed for localhost and 127.0.0.1)';
}

/**
 * Validates the fields present in a partial settings object (type, enum, range). Returns
 * an error message or null. `realm` allows `allowGuests`, which the global server has not.
 */
function oauthServerFieldsError(
  value: Record<string, unknown>,
  opts: { realm: boolean },
): string | null {
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
    return 'oauthServer.enabled must be a boolean';
  }
  if (value.offlineAccess !== undefined && typeof value.offlineAccess !== 'boolean') {
    return 'oauthServer.offlineAccess must be a boolean';
  }
  if (value.allowGuests !== undefined) {
    if (!opts.realm) return 'oauthServer.allowGuests is only available on realms';
    if (typeof value.allowGuests !== 'boolean') {
      return 'oauthServer.allowGuests must be a boolean';
    }
  }
  if (opts.realm && value.rateLimits !== undefined) {
    return 'oauthServer.rateLimits is only available on the global configuration';
  }
  if (value.loginUrl !== undefined && typeof value.loginUrl !== 'string') {
    return 'oauthServer.loginUrl must be a string';
  }
  if (
    typeof value.loginUrl === 'string' &&
    value.loginUrl !== '' &&
    loginUrlError(value.loginUrl)
  ) {
    return `oauthServer.${loginUrlError(value.loginUrl)}`;
  }
  if (
    value.consentMode !== undefined &&
    !(CONSENT_MODES as readonly unknown[]).includes(value.consentMode)
  ) {
    return `oauthServer.consentMode must be one of ${CONSENT_MODES.join(', ')}`;
  }
  if (value.allowedScopes !== undefined) {
    const scopes = value.allowedScopes;
    if (
      !Array.isArray(scopes) ||
      !scopes.every(s => (OAUTH_SERVER_SCOPES as readonly unknown[]).includes(s))
    ) {
      return `oauthServer.allowedScopes must be a subset of ${OAUTH_SERVER_SCOPES.join(', ')}`;
    }
  }
  const lifetime = value.accessTokenLifetime;
  if (lifetime !== undefined) {
    if (
      typeof lifetime !== 'number' ||
      !Number.isInteger(lifetime) ||
      lifetime < ACCESS_TOKEN_LIFETIME_MIN ||
      lifetime > ACCESS_TOKEN_LIFETIME_MAX
    ) {
      return `oauthServer.accessTokenLifetime must be an integer between ${ACCESS_TOKEN_LIFETIME_MIN} and ${ACCESS_TOKEN_LIFETIME_MAX} seconds`;
    }
  }
  const refresh = value.refreshTokenLifetime;
  if (refresh !== undefined) {
    if (typeof refresh !== 'number' || !Number.isInteger(refresh) || refresh < 1) {
      return 'oauthServer.refreshTokenLifetime must be a positive integer (seconds)';
    }
  }
  return null;
}

/** Enabling requires a loginUrl (https, or http on loopback). */
function oauthServerEnableError(merged: OAuthServerSettings): string | null {
  if (!merged.enabled) return null;
  if (merged.loginUrl === '') return 'oauthServer.loginUrl is required to enable';
  const urlError = loginUrlError(merged.loginUrl);
  return urlError ? `oauthServer.${urlError}` : null;
}

/** The whitelisted, validated fields of an admin write; `issuer` and `signing` never pass. */
export function pickOAuthServerPatch(
  value: unknown,
  opts: { realm: boolean },
): { patch: OAuthServerPatch; error: null } | { patch?: undefined; error: string } {
  if (!isRecord(value)) return { error: 'oauthServer must be an object' };
  const error = oauthServerFieldsError(value, opts);
  if (error) return { error };
  const patch: Record<string, unknown> = {};
  for (const key of [
    'enabled',
    'loginUrl',
    'consentMode',
    'allowedScopes',
    'accessTokenLifetime',
    'refreshTokenLifetime',
    'offlineAccess',
    ...(opts.realm ? ['allowGuests'] : []),
  ]) {
    if (value[key] !== undefined) {
      patch[key] = Array.isArray(value[key])
        ? [...(value[key] as unknown[])]
        : value[key];
    }
  }
  return { patch: patch as OAuthServerPatch, error: null };
}

/** The slug of a realm is locked once its OAuth server has been enabled (issuer frozen). */
export function isOauthServerSlugLocked(stored: unknown): boolean {
  const settings = oauthServerSettingsOf(stored);
  return settings.enabled || settings.issuer !== '';
}

/**
 * The settings a realm write results in: the stored ones with the patch laid over,
 * validated, with the issuer frozen on first enable. The stored issuer always wins.
 */
export function resolveRealmOAuthServer(params: {
  stored: unknown;
  patch: OAuthServerPatch | undefined;
  slug: string;
  hostUrl: unknown;
}): { settings: OAuthServerSettings; error: string | null; hostError?: true } {
  const base = oauthServerSettingsOf(params.stored);
  const settings: OAuthServerSettings = { ...base, ...(params.patch ?? {}) };
  settings.issuer = base.issuer;
  const error = oauthServerEnableError(settings);
  if (error) return { settings, error };
  if (settings.enabled && isReservedOidcSlug(params.slug)) {
    return {
      settings,
      error: `The OAuth server cannot be enabled on a realm with the reserved slug "${params.slug}"`,
    };
  }
  if (settings.enabled && settings.issuer === '') {
    const hostError =
      params.slug === ''
        ? 'The router hostUrl must be configured to enable the OAuth server'
        : issuerHostUrlError(params.hostUrl);
    if (hostError) return { settings, error: hostError, hostError: true };
    settings.issuer = realmIssuer(params.hostUrl, params.slug);
  }
  return { settings, error: null };
}

/** A write that switches a stored, enabled server off (its grants must be revoked). */
export function oauthServerDisabledBy(stored: unknown, next: unknown): boolean {
  return oauthServerSettingsOf(stored).enabled && !oauthServerSettingsOf(next).enabled;
}

/** Whether any realm-level or global setting wants the OIDC keyset to exist. */
export function oidcKeysRequired(
  globalSettings: unknown,
  anyRealmEnabled: boolean,
): boolean {
  return oauthServerSettingsOf(globalSettings).enabled || anyRealmEnabled;
}

type IncomingOAuthConfig = { oauthServer?: unknown; [key: string]: unknown };

export type OAuthConfigUpdateResult<T> =
  | { error: string; hostError?: true; incoming?: undefined }
  | { error: null; incoming: T };

/**
 * Caller-path preparation of a global config update (setConfig). Drops the server-managed
 * `issuer` and `signing`, validates the update against the config it results in, freezes
 * the issuer on first enable. The OIDC keypair is minted by the locked reconciler once
 * the config persists.
 */
export function prepareOAuthServerConfigUpdate<T extends IncomingOAuthConfig>(
  current: { oauthServer?: unknown } | null | undefined,
  incoming: T,
  hostUrl: unknown,
): OAuthConfigUpdateResult<T> {
  if (incoming?.oauthServer === undefined) return { error: null, incoming };
  const { error, patch } = pickOAuthServerPatch(incoming.oauthServer, { realm: false });
  if (error) return { error };
  const rawLimits = (incoming.oauthServer as Record<string, unknown>).rateLimits;
  if (rawLimits !== undefined) {
    const limitsError = oauthRateLimitsError(rawLimits);
    if (limitsError) return { error: limitsError };
  }
  const currentServer = oauthServerSettingsOf(current?.oauthServer);
  const merged = { ...currentServer, ...patch };
  const enableError = oauthServerEnableError(merged);
  if (enableError) return { error: enableError };
  const next: Record<string, unknown> = { ...patch };
  if (rawLimits !== undefined) {
    next.rateLimits = pickOAuthRateLimitsPatch(rawLimits as Record<string, unknown>);
  }
  if (merged.enabled && currentServer.issuer === '') {
    const hostError = issuerHostUrlError(hostUrl);
    if (hostError) return { error: hostError, hostError: true };
    next.issuer = globalIssuer(hostUrl);
  }
  return { error: null, incoming: { ...incoming, oauthServer: next } };
}

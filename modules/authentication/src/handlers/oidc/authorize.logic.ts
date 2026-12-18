import { isValidCodeChallenge } from './pkce.logic.js';
import { type OAuthErrorCode } from './oauthError.logic.js';

export type AuthorizeParams = Record<string, unknown>;

export type AuthorizeClient = {
  clientId: string;
  realm?: string | null;
  disabled?: boolean;
  redirectUris: string[];
  allowedScopes: string[];
  clientType?: 'confidential' | 'public';
  /** Missing means required. Public clients always need PKCE. */
  requirePkce?: boolean;
};

/** Public clients always need PKCE; a missing requirePkce counts as true. */
export function pkceRequired(
  client: Pick<AuthorizeClient, 'clientType' | 'requirePkce'>,
) {
  return client.clientType === 'public' || client.requirePkce !== false;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** Exact match, except that a registered loopback http URI matches any port (RFC 8252). */
export function redirectUriMatches(registered: readonly string[], candidate: string) {
  if (registered.includes(candidate)) return true;
  let given: URL;
  try {
    given = new URL(candidate);
  } catch {
    return false;
  }
  if (given.protocol !== 'http:' || !LOOPBACK_HOSTS.has(given.hostname)) return false;
  return registered.some(uri => {
    try {
      const reg = new URL(uri);
      return (
        reg.protocol === 'http:' &&
        reg.hostname === given.hostname &&
        reg.pathname === given.pathname &&
        reg.search === given.search
      );
    } catch {
      return false;
    }
  });
}

export type ClientCheck =
  { ok: true; redirectUri: string } | { ok: false; description: string };

/**
 * RFC 6749 4.1.2.1: an unknown, disabled or foreign client or an unregistered redirect URI
 * must never be redirected to. `issuerRealm` is the realm team id of the issuer (null for
 * the global one).
 */
export function checkClientAndRedirect(
  params: AuthorizeParams,
  client: AuthorizeClient | null,
  issuerRealm: string | null,
): ClientCheck {
  if (!str(params.client_id)) return { ok: false, description: 'client_id is required' };
  const clientRealm = client?.realm ? String(client.realm) : null;
  if (!client || client.disabled || clientRealm !== issuerRealm) {
    return { ok: false, description: 'Unknown client' };
  }
  const redirectUri = str(params.redirect_uri);
  if (!redirectUri) return { ok: false, description: 'redirect_uri is required' };
  if (!redirectUriMatches(client.redirectUris, redirectUri)) {
    return { ok: false, description: 'redirect_uri is not registered for this client' };
  }
  return { ok: true, redirectUri };
}

export type AuthorizeRequestFields = {
  scope: string[];
  state?: string;
  nonce?: string;
  /** Absent only for a client that does not require PKCE and sent no challenge. */
  codeChallenge?: string;
  codeChallengeMethod?: 'S256';
  prompt: string[];
  maxAge?: number;
};

export type AuthorizeValidation =
  | { ok: true; request: AuthorizeRequestFields }
  | { ok: false; error: OAuthErrorCode; description: string };

const PROMPT_VALUES = ['none', 'login', 'consent'];
const MAX_AGE_LIMIT = 31_536_000;
const MAX_FIELD = 2048;

/**
 * The scopes a request may carry: those the client and the server both allow;
 * `offline_access` only with the server's offline access on. Unknown scopes are an error.
 */
export function resolveScopes(
  requested: string[],
  clientScopes: readonly string[],
  serverScopes: readonly string[],
  offlineAccess: boolean,
): { ok: true; scope: string[] } | { ok: false; description: string } {
  const allowed = clientScopes.filter(scope => serverScopes.includes(scope));
  const rejected = requested.filter(
    scope => scope !== 'offline_access' && !allowed.includes(scope),
  );
  if (rejected.length > 0) {
    return { ok: false, description: `Scope not allowed: ${rejected.join(' ')}` };
  }
  const scope = requested.filter(
    s => s !== 'offline_access' || (offlineAccess && allowed.includes(s)),
  );
  return { ok: true, scope };
}

/**
 * Validates the protocol parameters of an authorization request once the client and
 * redirect URI are known. Failures are redirected to the client (see errorRedirectUrl).
 */
export function validateAuthorizeParams(
  params: AuthorizeParams,
  client: Pick<AuthorizeClient, 'allowedScopes' | 'requirePkce' | 'clientType'>,
  server: { allowedScopes: readonly string[]; offlineAccess: boolean },
): AuthorizeValidation {
  const fail = (error: OAuthErrorCode, description: string): AuthorizeValidation => ({
    ok: false,
    error,
    description,
  });
  if (params.request !== undefined) {
    return fail('request_not_supported', 'The request parameter is not supported');
  }
  if (params.request_uri !== undefined) {
    return fail(
      'request_uri_not_supported',
      'The request_uri parameter is not supported',
    );
  }
  if (params.response_type !== 'code') {
    return fail('unsupported_response_type', 'response_type must be code');
  }
  if (params.response_mode !== undefined && params.response_mode !== 'query') {
    return fail('invalid_request', 'response_mode must be query');
  }
  for (const key of ['state', 'nonce'] as const) {
    const value = params[key];
    if (value !== undefined && (typeof value !== 'string' || value.length > MAX_FIELD)) {
      return fail('invalid_request', `${key} is invalid`);
    }
  }
  const scopeText = str(params.scope);
  if (!scopeText) return fail('invalid_scope', 'scope is required');
  const requested = Array.from(new Set(scopeText.split(/ +/).filter(Boolean)));
  if (!requested.includes('openid')) {
    return fail('invalid_scope', 'scope must include openid');
  }
  const resolved = resolveScopes(
    requested,
    client.allowedScopes,
    server.allowedScopes,
    server.offlineAccess,
  );
  if (!resolved.ok) return fail('invalid_scope', resolved.description);

  const challenge = str(params.code_challenge);
  // only a confidential client whose admin turned requirePkce off may skip PKCE; a
  // challenge it does send is still checked, and binds the code like any other
  const usePkce = challenge !== undefined || pkceRequired(client);
  if (usePkce) {
    if (!challenge) return fail('invalid_request', 'code_challenge is required (PKCE)');
    if (params.code_challenge_method !== 'S256') {
      return fail('invalid_request', 'code_challenge_method must be S256');
    }
    if (!isValidCodeChallenge(challenge)) {
      return fail('invalid_request', 'code_challenge is malformed');
    }
  } else {
    if (params.code_challenge_method !== undefined) {
      return fail('invalid_request', 'code_challenge_method without code_challenge');
    }
    // without PKCE the nonce is the only injection defence (RFC 9700 2.1.1)
    if (!str(params.nonce))
      return fail('invalid_request', 'nonce is required without PKCE');
  }

  let prompt: string[] = [];
  if (params.prompt !== undefined) {
    if (typeof params.prompt !== 'string')
      return fail('invalid_request', 'prompt is invalid');
    prompt = Array.from(new Set(params.prompt.split(/ +/).filter(Boolean)));
    if (prompt.some(p => !PROMPT_VALUES.includes(p))) {
      return fail('invalid_request', 'prompt must be none, login or consent');
    }
    if (prompt.includes('none') && prompt.length > 1) {
      return fail('invalid_request', 'prompt none cannot be combined with other values');
    }
    // v1 has no silent session: the login happens at the operator's login page
    if (prompt.includes('none')) {
      return fail(
        'login_required',
        'Silent authentication (prompt=none) is not supported',
      );
    }
  }

  let maxAge: number | undefined;
  if (params.max_age !== undefined) {
    const text = String(params.max_age);
    const n = /^\d+$/.test(text) ? Number(text) : NaN;
    if (!Number.isSafeInteger(n) || n > MAX_AGE_LIMIT) {
      return fail('invalid_request', 'max_age must be a non-negative integer');
    }
    maxAge = n;
  }

  return {
    ok: true,
    request: {
      scope: resolved.scope,
      state: str(params.state),
      nonce: str(params.nonce),
      ...(challenge && {
        codeChallenge: challenge,
        codeChallengeMethod: 'S256' as const,
      }),
      prompt,
      maxAge,
    },
  };
}

/** The redirect to the client carrying an error (RFC 6749 4.1.2.1, RFC 9207 `iss`). */
export function errorRedirectUrl(
  redirectUri: string,
  issuer: string,
  error: OAuthErrorCode,
  description: string | undefined,
  state: string | undefined,
): string {
  const url = new URL(redirectUri);
  url.searchParams.set('error', error);
  if (description) url.searchParams.set('error_description', description);
  if (state) url.searchParams.set('state', state);
  url.searchParams.set('iss', issuer);
  return url.toString();
}

export function successRedirectUrl(
  redirectUri: string,
  issuer: string,
  code: string,
  state: string | undefined,
): string {
  const url = new URL(redirectUri);
  url.searchParams.set('code', code);
  if (state) url.searchParams.set('state', state);
  url.searchParams.set('iss', issuer);
  return url.toString();
}

/** The operator's login page with the request id appended (the login URL is trusted config). */
export function loginRedirectUrl(loginUrl: string, requestId: string): string {
  const url = new URL(loginUrl);
  url.searchParams.set('oauth_request', requestId);
  return url.toString();
}

export function bindingCookieName(requestId: string): string {
  return `cnd_oidc_${requestId.slice(0, 16)}`;
}

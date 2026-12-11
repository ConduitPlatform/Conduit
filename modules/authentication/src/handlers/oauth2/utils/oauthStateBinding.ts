import { createHash, randomBytes, timingSafeEqual } from 'crypto';

/** Name of the cookie that ties an OAuth callback to the browser that started the flow. */
export const OAUTH_STATE_COOKIE = 'cnd_oauth_state';
/** Path of the OAuth callback routes, relative to the router's host URL. */
export const OAUTH_STATE_COOKIE_PATH = '/hook/authentication';
/** Same lifetime as the state token. */
export const OAUTH_STATE_COOKIE_MAX_AGE_MS = 10 * 60 * 1000;

export type StateBindingMode = 'auto' | 'required' | 'off';

export interface StateBindingConfig {
  oAuth?: { stateBinding?: unknown };
  accessTokens?: { setCookie?: unknown };
  refreshTokens?: { setCookie?: unknown };
}

export interface StateBindingCookie {
  name: string;
  value: string;
  options: {
    httpOnly: boolean;
    secure: boolean;
    sameSite: string;
    maxAge: number;
    path: string;
  };
}

/**
 * The cookie path of the callback routes: the path of the router's host URL (it may be
 * served under a prefix) followed by the callback prefix. Falls back to the bare prefix
 * when the host URL is not set or not an absolute URL.
 */
export function stateCookiePath(hostUrl?: unknown): string {
  if (typeof hostUrl !== 'string' || hostUrl === '') return OAUTH_STATE_COOKIE_PATH;
  try {
    const prefix = new URL(hostUrl).pathname.replace(/\/+$/, '');
    return `${prefix}${OAUTH_STATE_COOKIE_PATH}`;
  } catch {
    return OAUTH_STATE_COOKIE_PATH;
  }
}

/**
 * Whether a request comes from a browser: browsers send fetch metadata or an `Origin`
 * header, and navigations ask for HTML. Other clients (native apps, scripts) do not keep
 * the cookie the init response sets.
 */
export function isBrowserRequest(headersInput: object | undefined): boolean {
  if (!headersInput) return false;
  const headers = headersInput as Record<string, unknown>;
  const has = (name: string) => typeof headers[name] === 'string' && headers[name] !== '';
  if (has('sec-fetch-mode') || has('sec-fetch-dest') || has('origin')) return true;
  const accept = headers['accept'];
  return typeof accept === 'string' && accept.includes('text/html');
}

export function resolveStateBindingMode(config: StateBindingConfig): StateBindingMode {
  const mode = config.oAuth?.stateBinding;
  return mode === 'required' || mode === 'off' ? mode : 'auto';
}

/**
 * Whether the flow is bound to the browser that started it. `required` always binds, `off`
 * never does. `auto` binds when tokens are delivered as cookies and the init request comes
 * from a browser, which is the client that stores the binding cookie.
 */
export function shouldBindState(
  config: StateBindingConfig,
  request: { browser?: boolean } = {},
): boolean {
  switch (resolveStateBindingMode(config)) {
    case 'off':
      return false;
    case 'required':
      return true;
    default: {
      if (request.browser === false) return false;
      return !!(config.accessTokens?.setCookie || config.refreshTokens?.setCookie);
    }
  }
}

export function hashStateNonce(nonce: string): string {
  return createHash('sha256').update(nonce).digest('hex');
}

export function createStateNonce(): { nonce: string; hash: string } {
  const nonce = randomBytes(32).toString('base64url');
  return { nonce, hash: hashStateNonce(nonce) };
}

/** Whether the nonce from the cookie matches the hash stored in the state data. */
export function verifyStateNonce(storedHash: unknown, cookieValue: unknown): boolean {
  if (typeof storedHash !== 'string' || typeof cookieValue !== 'string') return false;
  if (storedHash === '' || cookieValue === '') return false;
  const expected = Buffer.from(storedHash, 'utf8');
  const actual = Buffer.from(hashStateNonce(cookieValue), 'utf8');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/**
 * The binding cookie. A callback delivered by a cross-site POST (`form_post` response mode)
 * does not carry a `Lax` cookie, so those flows use `None` (still `Secure`).
 */
export function buildStateCookie(
  nonce: string,
  crossSiteCallback: boolean = false,
  path: string = OAUTH_STATE_COOKIE_PATH,
): StateBindingCookie {
  return {
    name: OAUTH_STATE_COOKIE,
    value: nonce,
    options: {
      httpOnly: true,
      secure: true,
      sameSite: crossSiteCallback ? 'none' : 'lax',
      maxAge: OAUTH_STATE_COOKIE_MAX_AGE_MS,
      path,
    },
  };
}

/** A fresh PKCE code verifier (RFC 7636, 43 characters). */
export function generateCodeVerifier(): string {
  return randomBytes(32).toString('base64url');
}

/** The S256 code challenge of a verifier. */
export function codeChallengeFor(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

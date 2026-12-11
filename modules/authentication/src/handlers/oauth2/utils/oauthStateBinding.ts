import { createHash, randomBytes, timingSafeEqual } from 'crypto';

export const OAUTH_STATE_COOKIE = 'cnd_oauth_state';
const OAUTH_STATE_COOKIE_PATH = '/hook/authentication';
const OAUTH_STATE_COOKIE_MAX_AGE_MS = 10 * 60 * 1000;

type StateBindingMode = 'auto' | 'required' | 'off';

interface StateBindingConfig {
  oAuth?: { stateBinding?: unknown };
  accessTokens?: { setCookie?: unknown };
  refreshTokens?: { setCookie?: unknown };
}

interface StateBindingCookie {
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

// the router may be served under a path prefix
export function stateCookiePath(hostUrl?: unknown): string {
  if (typeof hostUrl !== 'string' || hostUrl === '') return OAUTH_STATE_COOKIE_PATH;
  try {
    const prefix = new URL(hostUrl).pathname.replace(/\/+$/, '');
    return `${prefix}${OAUTH_STATE_COOKIE_PATH}`;
  } catch {
    return OAUTH_STATE_COOKIE_PATH;
  }
}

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

export function shouldBindState(config: StateBindingConfig, browser = true): boolean {
  switch (resolveStateBindingMode(config)) {
    case 'off':
      return false;
    case 'required':
      return true;
    default:
      if (!browser) return false;
      return !!(config.accessTokens?.setCookie || config.refreshTokens?.setCookie);
  }
}

export function hashStateNonce(nonce: string): string {
  return createHash('sha256').update(nonce).digest('hex');
}

export function createStateNonce(): { nonce: string; hash: string } {
  const nonce = randomBytes(32).toString('base64url');
  return { nonce, hash: hashStateNonce(nonce) };
}

export function verifyStateNonce(storedHash: unknown, cookieValue: unknown): boolean {
  if (typeof storedHash !== 'string' || typeof cookieValue !== 'string') return false;
  if (storedHash === '' || cookieValue === '') return false;
  const expected = Buffer.from(storedHash, 'utf8');
  const actual = Buffer.from(hashStateNonce(cookieValue), 'utf8');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

// a cross-site `form_post` callback does not carry a `Lax` cookie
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

export function generateCodeVerifier(): string {
  return randomBytes(32).toString('base64url');
}

export function codeChallengeFor(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

const OIDC_PUBLIC_PATH =
  /^\/hook\/authentication\/oidc(?:\/[^/]+)?\/(?:\.well-known\/openid-configuration|jwks|token|userinfo|revoke)$/;

/** Endpoints browsers call cross-origin with bearer tokens or client credentials, never cookies. */
export function isOidcPublicPath(path: string): boolean {
  return OIDC_PUBLIC_PATH.test(path);
}

export const OIDC_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '600',
} as const;

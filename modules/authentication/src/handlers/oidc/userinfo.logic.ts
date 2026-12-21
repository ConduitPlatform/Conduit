import { OAuthProtocolError } from './oauthError.logic.js';

/**
 * The bearer token of a userinfo request: the Authorization header or, for POST, the form
 * `access_token` (RFC 6750 2.1, 2.2). Null when none was sent; both is an error.
 */
export function extractBearerToken(
  authorization: unknown,
  bodyToken: unknown,
): string | null {
  const header =
    typeof authorization === 'string' && /^bearer\s+\S/i.test(authorization)
      ? authorization.replace(/^bearer\s+/i, '').trim()
      : null;
  const body = typeof bodyToken === 'string' && bodyToken !== '' ? bodyToken : null;
  if (header && body) {
    throw new OAuthProtocolError(
      'invalid_request',
      'Use one method to send the access token',
      {
        status: 400,
      },
    );
  }
  return header ?? body;
}

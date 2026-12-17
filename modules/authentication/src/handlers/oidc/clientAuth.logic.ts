import { verifyClientSecret } from '../../admin/oauthClients.logic.js';
import { OAuthProtocolError } from './oauthError.logic.js';

export type ClientCredentials = {
  method: 'client_secret_basic' | 'client_secret_post' | 'none';
  clientId: string;
  clientSecret?: string;
};

export type AuthenticatableClient = {
  clientType: 'confidential' | 'public';
  tokenEndpointAuthMethod: 'client_secret_basic' | 'client_secret_post' | 'none';
  clientSecretHash?: string | null;
  disabled?: boolean;
};

function basicChallenge() {
  return { 'WWW-Authenticate': 'Basic realm="oauth", charset="UTF-8"' };
}

export function invalidClient(
  basic: boolean,
  description = 'Client authentication failed',
) {
  return new OAuthProtocolError('invalid_client', description, {
    status: 401,
    headers: basic ? basicChallenge() : {},
  });
}

/** application/x-www-form-urlencoded decoding of RFC 6749 2.3.1 (`+` is a space). */
function formDecode(value: string): string | null {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return null;
  }
}

/**
 * The client credentials of a token-endpoint request: the Basic header or the body, never
 * both with a secret (RFC 6749 2.3). `none` carries only a body `client_id`.
 */
export function parseClientCredentials(
  authorization: unknown,
  body: { client_id?: unknown; client_secret?: unknown },
): ClientCredentials {
  const bodyId =
    typeof body.client_id === 'string' && body.client_id !== '' ? body.client_id : null;
  const bodySecret =
    typeof body.client_secret === 'string' && body.client_secret !== ''
      ? body.client_secret
      : null;
  if (typeof authorization === 'string' && /^basic\s/i.test(authorization)) {
    if (bodySecret !== null) {
      throw new OAuthProtocolError(
        'invalid_request',
        'Use one client authentication method per request',
      );
    }
    const decoded = Buffer.from(
      authorization.replace(/^basic\s+/i, '').trim(),
      'base64',
    ).toString('utf8');
    const colon = decoded.indexOf(':');
    const id = colon < 0 ? null : formDecode(decoded.slice(0, colon));
    const secret = colon < 0 ? null : formDecode(decoded.slice(colon + 1));
    if (!id || secret === null) throw invalidClient(true, 'Malformed Basic credentials');
    if (bodyId !== null && bodyId !== id) {
      throw new OAuthProtocolError(
        'invalid_request',
        'client_id does not match the credentials',
      );
    }
    return { method: 'client_secret_basic', clientId: id, clientSecret: secret };
  }
  if (bodyId === null) throw invalidClient(false, 'Missing client credentials');
  if (bodySecret !== null) {
    return { method: 'client_secret_post', clientId: bodyId, clientSecret: bodySecret };
  }
  return { method: 'none', clientId: bodyId };
}

/** Checks the presented credentials against the client's registered method and secret. */
export function authenticateClient(
  client: AuthenticatableClient | null,
  credentials: ClientCredentials,
): void {
  const basic = credentials.method === 'client_secret_basic';
  if (!client || client.disabled) throw invalidClient(basic);
  if (client.tokenEndpointAuthMethod !== credentials.method) throw invalidClient(basic);
  if (client.clientType === 'public') {
    if (credentials.clientSecret !== undefined) throw invalidClient(basic);
    return;
  }
  if (
    credentials.clientSecret === undefined ||
    !client.clientSecretHash ||
    !verifyClientSecret(credentials.clientSecret, client.clientSecretHash)
  ) {
    throw invalidClient(basic);
  }
}

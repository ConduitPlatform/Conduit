/** RFC 6749 / OIDC error codes the OAuth endpoints answer with. */
export type OAuthErrorCode =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_grant'
  | 'invalid_scope'
  | 'invalid_token'
  | 'unauthorized_client'
  | 'unsupported_grant_type'
  | 'unsupported_response_type'
  | 'access_denied'
  | 'login_required'
  | 'consent_required'
  | 'request_not_supported'
  | 'request_uri_not_supported'
  | 'server_error';

const STATUS: Record<OAuthErrorCode, number> = {
  invalid_request: 400,
  invalid_client: 401,
  invalid_grant: 400,
  invalid_scope: 400,
  invalid_token: 401,
  unauthorized_client: 400,
  unsupported_grant_type: 400,
  unsupported_response_type: 400,
  access_denied: 400,
  login_required: 400,
  consent_required: 400,
  request_not_supported: 400,
  request_uri_not_supported: 400,
  server_error: 500,
};

export class OAuthProtocolError extends Error {
  readonly status: number;
  readonly headers: Record<string, string>;

  constructor(
    readonly error: OAuthErrorCode,
    readonly description?: string,
    options: { status?: number; headers?: Record<string, string> } = {},
  ) {
    super(description ?? error);
    this.status = options.status ?? STATUS[error];
    this.headers = options.headers ?? {};
  }
}

export const NO_STORE_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
};

/** A handler response with the status and headers of the OAuth endpoints. */
export function jsonResponse(
  statusCode: number,
  body: Record<string, unknown>,
  headers: Record<string, string> = NO_STORE_HEADERS,
) {
  return { statusCode, headers: { ...headers }, result: JSON.stringify(body) };
}

export function errorBody(error: OAuthErrorCode, description?: string) {
  return { error, ...(description ? { error_description: description } : {}) };
}

/** The token, revoke and authorize-without-redirect error response (RFC 6749 5.2). */
export function protocolErrorResponse(err: OAuthProtocolError) {
  return jsonResponse(err.status, errorBody(err.error, err.description), {
    ...NO_STORE_HEADERS,
    ...err.headers,
  });
}

function quote(value: string) {
  return value.replace(/["\\\r\n]/g, ' ');
}

/** RFC 6750 `WWW-Authenticate` for the userinfo endpoint. */
export function bearerChallenge(error?: OAuthErrorCode, description?: string): string {
  const parts = error
    ? [
        `error="${error}"`,
        ...(description ? [`error_description="${quote(description)}"`] : []),
      ]
    : [];
  return parts.length > 0 ? `Bearer ${parts.join(', ')}` : 'Bearer';
}

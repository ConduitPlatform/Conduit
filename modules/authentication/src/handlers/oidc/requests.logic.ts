export type ReauthenticationInput = {
  /** seconds since epoch of the session's login */
  authTime: number;
  /** seconds, from the request */
  maxAge?: number;
  prompt: readonly string[];
  /** ms epoch the authorization request was created */
  requestedAt: number;
  /** ms epoch */
  now: number;
};

/**
 * Whether the session is too old for the request: `max_age` exceeded, or `prompt=login`
 * with a login older than the request. The client gets login_required.
 */
export function evaluateReauthentication(
  input: ReauthenticationInput,
): { error: 'login_required'; description: string } | null {
  if (input.maxAge !== undefined && input.now / 1000 - input.authTime > input.maxAge) {
    return { error: 'login_required', description: 'The session is older than max_age' };
  }
  // auth_time has second resolution
  if (input.prompt.includes('login') && input.authTime * 1000 < input.requestedAt - 999) {
    return {
      error: 'login_required',
      description: 'prompt=login requires a fresh login',
    };
  }
  return null;
}

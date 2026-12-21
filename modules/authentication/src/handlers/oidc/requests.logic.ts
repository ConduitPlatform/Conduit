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
  // auth_time has second resolution: a login at the time of the request is fresh
  const loggedInForRequest = input.authTime * 1000 >= input.requestedAt - 999;
  if (
    input.maxAge !== undefined &&
    !loggedInForRequest &&
    input.now / 1000 - input.authTime > input.maxAge
  ) {
    return { error: 'login_required', description: 'The session is older than max_age' };
  }
  if (input.prompt.includes('login') && !loggedInForRequest) {
    return {
      error: 'login_required',
      description: 'prompt=login requires a fresh login',
    };
  }
  return null;
}

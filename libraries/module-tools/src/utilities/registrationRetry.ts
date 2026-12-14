// grpc status codes that retrying cannot fix: bad GRPC_KEY or module name mismatch
// (PERMISSION_DENIED), missing credentials (UNAUTHENTICATED), invalid request (INVALID_ARGUMENT).
const PERMANENT_CODES = new Set([7, 16, 3]);

export function isPermanentRegistrationError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'number' && PERMANENT_CODES.has(code);
}

const backoffMs = (attempt: number, capMs: number) =>
  Math.min(500 * 2 ** Math.min(attempt, 10), capMs);

/** 500ms doubling, capped at 10s. */
export function registrationRetryDelayMs(attempt: number): number {
  return backoffMs(attempt, 10_000);
}

const INTERNAL_CODE = 13;

/**
 * Like `registrationRetryDelayMs`, but a receiver that keeps answering INTERNAL (core
 * and the router answer that for a route definition they cannot process, which another
 * try does not fix, though a transient fault looks the same) is asked less and less
 * often: 500ms doubling, capped at 60s.
 */
export function registrationRetryDelayForError(attempt: number, err: unknown): number {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  if (code !== INTERNAL_CODE) return registrationRetryDelayMs(attempt);
  return backoffMs(attempt, 60_000);
}

/**
 * Registers until it succeeds: core restarting mid-startup is transient, not a reason to die.
 * Resolves false when `shouldStop` turned true (shutdown); throws permanent errors.
 */
export async function registerWithRetry(deps: {
  register: () => Promise<unknown>;
  sleep: (ms: number) => Promise<void>;
  shouldStop: () => boolean;
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void;
}): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    if (deps.shouldStop()) return false;
    try {
      await deps.register();
      return true;
    } catch (err) {
      if (isPermanentRegistrationError(err)) throw err;
      const delay = registrationRetryDelayMs(attempt);
      deps.onRetry?.(err, attempt, delay);
      await deps.sleep(delay);
    }
  }
}

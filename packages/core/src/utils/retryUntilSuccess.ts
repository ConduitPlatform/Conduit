export type RetryUntilSuccessOptions = {
  /** Delay before the second attempt. Doubles after each failure. Minimum 1. */
  initialDelayMs?: number;
  /**
   * Upper bound for the delay between attempts. Clamped to the range
   * [initialDelayMs, 2^31-1], the largest delay a timer accepts.
   */
  maxDelayMs?: number;
  /**
   * Called after each failed attempt, before waiting `delayMs`. `elapsedMs` is the
   * time since the first attempt started. For reporting only: an exception thrown
   * here is swallowed so that it cannot end the retry loop.
   */
  onRetry?: (attempt: number, error: unknown, delayMs: number, elapsedMs: number) => void;
  /**
   * Lets an external signal cut the current wait short. Called once per wait with a
   * callback that ends it; returns an unsubscribe function, which is called when the
   * wait ends, however it ends.
   */
  retryNow?: (retry: () => void) => () => void;
  /** Test hook; defaults to an unref'd setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** Test hook; defaults to Date.now. */
  now?: () => number;
};

const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

// unref: a pending retry must not keep the process alive during shutdown.
const defaultSleep = (ms: number) =>
  new Promise<void>(resolve => {
    setTimeout(resolve, ms).unref();
  });

/**
 * Runs `task` until it resolves, waiting with capped exponential backoff between
 * failed attempts. For startup steps that must eventually succeed, such as reaching
 * a peer whose address does not resolve yet.
 */
export async function retryUntilSuccess<T>(
  task: () => Promise<T>,
  options: RetryUntilSuccessOptions = {},
): Promise<T> {
  const { onRetry, retryNow } = options;
  const initialDelayMs = Math.min(
    Math.max(options.initialDelayMs ?? 1000, 1),
    MAX_TIMER_DELAY_MS,
  );
  const maxDelayMs = Math.max(
    Math.min(options.maxDelayMs ?? 30_000, MAX_TIMER_DELAY_MS),
    initialDelayMs,
  );
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const startedAt = now();
  let delayMs = initialDelayMs;
  for (let attempt = 1; ; attempt++) {
    try {
      return await task();
    } catch (error) {
      try {
        onRetry?.(attempt, error, delayMs, now() - startedAt);
      } catch {
        // Reporting must not decide whether the retry loop survives.
      }
      let unsubscribe: (() => void) | undefined;
      try {
        const wakeUp = retryNow
          ? new Promise<void>(resolve => {
              unsubscribe = retryNow(resolve);
            })
          : undefined;
        await (wakeUp ? Promise.race([sleep(delayMs), wakeUp]) : sleep(delayMs));
      } finally {
        unsubscribe?.();
      }
      delayMs = Math.min(delayMs * 2, maxDelayMs);
    }
  }
}

export type RetryUntilSuccessOptions = {
  /** Delay before the second attempt. Doubles after each failure. */
  initialDelayMs?: number;
  /** Upper bound for the delay between attempts. */
  maxDelayMs?: number;
  /** Called after each failed attempt, before waiting `delayMs`. */
  onRetry?: (attempt: number, error: unknown, delayMs: number) => void;
  sleep?: (ms: number) => Promise<void>;
};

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
  const { initialDelayMs = 1000, maxDelayMs = 30_000, onRetry } = options;
  const sleep = options.sleep ?? defaultSleep;
  let delayMs = initialDelayMs;
  for (let attempt = 1; ; attempt++) {
    try {
      return await task();
    } catch (error) {
      onRetry?.(attempt, error, delayMs);
      await sleep(delayMs);
      delayMs = Math.min(delayMs * 2, maxDelayMs);
    }
  }
}

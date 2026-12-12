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
   * wait ends, however it ends. If it throws, the wait is a plain sleep.
   */
  retryNow?: (retry: () => void) => () => void;
  /**
   * Checked before every attempt and after every failure: once true, the loop ends with
   * a RetryStoppedError instead of trying (or sleeping) again. For shutdown, so that a
   * retry cannot start work, such as a state write, after it began.
   */
  isStopped?: () => boolean;
  /** Test hook; defaults to an unref'd setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** Test hook; defaults to Date.now. */
  now?: () => number;
};

const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export class RetryStoppedError extends Error {
  constructor() {
    super('retry stopped: the process is shutting down');
    this.name = 'RetryStoppedError';
  }
}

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
  const { onRetry, retryNow, isStopped } = options;
  // NaN and Infinity pass through Math.min/max clamps (or poison them), so they
  // fall back to the defaults instead.
  const finiteOr = (value: number | undefined, fallback: number) =>
    Number.isFinite(value) ? value! : fallback;
  const initialDelayMs = Math.min(
    Math.max(finiteOr(options.initialDelayMs, 1000), 1),
    MAX_TIMER_DELAY_MS,
  );
  const maxDelayMs = Math.max(
    Math.min(finiteOr(options.maxDelayMs, 30_000), MAX_TIMER_DELAY_MS),
    initialDelayMs,
  );
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const startedAt = now();
  let delayMs = initialDelayMs;
  for (let attempt = 1; ; attempt++) {
    if (isStopped?.()) throw new RetryStoppedError();
    try {
      return await task();
    } catch (error) {
      if (isStopped?.()) throw new RetryStoppedError();
      try {
        onRetry?.(attempt, error, delayMs, now() - startedAt);
      } catch {
        // Reporting must not decide whether the retry loop survives.
      }
      let unsubscribe: (() => void) | undefined;
      try {
        let wakeUp: Promise<void> | undefined;
        if (retryNow) {
          let wake!: () => void;
          wakeUp = new Promise<void>(resolve => {
            wake = resolve;
          });
          // Subscribed outside the promise executor: a throw in there would become a
          // rejection of the race below instead of reaching this catch.
          try {
            unsubscribe = retryNow(wake);
          } catch {
            // A broken wake-up source must not end the loop; fall back to plain sleep.
            wakeUp = undefined;
          }
        }
        await (wakeUp ? Promise.race([sleep(delayMs), wakeUp]) : sleep(delayMs));
      } finally {
        unsubscribe?.();
      }
      delayMs = Math.min(delayMs * 2, maxDelayMs);
    }
  }
}

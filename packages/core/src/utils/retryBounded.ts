/** Test hook; defaults to an unref'd setTimeout. */
const defaultSleep = (ms: number) =>
  new Promise<void>(resolve => {
    setTimeout(resolve, ms).unref();
  });

/**
 * Runs `task` up to `attempts` times, `delayMs` apart, and rethrows the last error.
 * For work that fails only because another process has not caught up yet.
 */
export async function retryBounded<T>(
  task: () => Promise<T>,
  options: {
    attempts: number;
    delayMs: number;
    sleep?: (ms: number) => Promise<void>;
    onRetry?: (attempt: number, error: unknown) => void;
  },
): Promise<T> {
  const sleep = options.sleep ?? defaultSleep;
  for (let attempt = 1; ; attempt++) {
    try {
      return await task();
    } catch (error) {
      if (attempt >= options.attempts) throw error;
      try {
        options.onRetry?.(attempt, error);
      } catch {
        // reporting must not end the retries
      }
      await sleep(options.delayMs);
    }
  }
}

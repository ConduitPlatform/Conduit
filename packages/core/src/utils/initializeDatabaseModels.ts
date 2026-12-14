import type { retryUntilSuccess } from './retryUntilSuccess.js';

/**
 * Each failed attempt can itself take several seconds, because the gRPC client
 * retries UNAVAILABLE internally, so the time since the first attempt is a better
 * signal than the attempt count. Matches the waitForDbSync timeout: past it, module
 * config reads are already falling back without the initial sync.
 */
export const DB_INIT_ERROR_AFTER_MS = 30_000;

export type InitializeDatabaseModelsOptions = {
  /**
   * Injected so that this module has no runtime imports: the tests load it through
   * node's type stripping, which cannot resolve the `.js` specifiers used in src.
   */
  retry: typeof retryUntilSuccess;
  initializeModels: () => Promise<unknown>;
  /** Runs once the models are initialized; a rejection propagates to the caller. */
  onReady: () => Promise<unknown> | unknown;
  logger: {
    log: (message: string) => void;
    warn: (message: string) => void;
    error: (message: string | Error) => void;
  };
  /** Subscribes to "retry now" signals, such as the database coming up. */
  retryNow?: (retry: () => void) => () => void;
  /** Upper bound for the delay between attempts. */
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export async function initializeDatabaseModels(
  options: InitializeDatabaseModelsOptions,
): Promise<void> {
  const { retry, initializeModels, onReady, logger, retryNow, maxDelayMs, sleep, now } =
    options;
  let failures = 0;
  await retry(initializeModels, {
    maxDelayMs,
    retryNow,
    sleep,
    now,
    onRetry: (attempt, err, delayMs, elapsedMs) => {
      failures = attempt;
      const reason = err instanceof Error ? err.message : String(err);
      const message = `Database model initialization failed (attempt ${attempt}), retrying in ${delayMs}ms: ${reason}`;
      // A short outage is expected during startup; past that, a failure that keeps
      // repeating (such as a broken migration) must stand out in the logs.
      if (elapsedMs >= DB_INIT_ERROR_AFTER_MS) {
        logger.error(message);
        logger.error(err instanceof Error ? err : new Error(reason));
      } else {
        logger.warn(message);
      }
    },
  });
  if (failures > 0) {
    logger.log(`Database models initialized after ${failures + 1} attempts`);
  }
  await onReady();
}

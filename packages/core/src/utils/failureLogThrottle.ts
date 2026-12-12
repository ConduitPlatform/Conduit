export const CHECK_FAILURE_LOG_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Decides which health check failures of unreachable modules are worth a log line:
 * the first one of an outage, then at most one per interval, and the recovery.
 * An outage can last for days while the module is rechecked up to once a minute.
 */
export function createFailureLogThrottle(
  intervalMs: number = CHECK_FAILURE_LOG_INTERVAL_MS,
) {
  const lastLoggedAt = new Map<string, number>();
  return {
    /** A check failed: true when it should be logged. */
    onFailure(name: string, now: number): boolean {
      const last = lastLoggedAt.get(name);
      if (last !== undefined && now - last < intervalMs) return false;
      lastLoggedAt.set(name, now);
      return true;
    },
    /** A check answered: true when the module was failing, i.e. the recovery is news. */
    onSuccess(name: string): boolean {
      return lastLoggedAt.delete(name);
    },
  };
}

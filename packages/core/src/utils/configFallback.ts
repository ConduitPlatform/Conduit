export type ConfigFallbackDeps<T> = {
  name: string;
  /** The Redis read; null/undefined (or a throw) means the config is not readable. */
  read: () => Promise<T | null | undefined>;
  /** The last config seen for this module. */
  recall: () => T | undefined;
  remember: (value: T) => void;
  /** Throttle for the warning, see createFailureLogThrottle. */
  throttle: {
    onFailure(name: string, now: number): boolean;
    onSuccess(name: string): boolean;
  };
  now: () => number;
  warn: (message: string) => void;
  info?: (message: string) => void;
  /** Called on every failed read, e.g. to ask for a repair of Redis. */
  onUnreadable?: () => void;
};

/**
 * A per-request config read must never fail the request: when the config is missing or
 * unreadable, the last known one is used (null when there is none, the caller then
 * applies its defaults), with one warning per throttle interval.
 */
export async function readConfigWithFallback<T>(
  deps: ConfigFallbackDeps<T>,
): Promise<T | null> {
  let reason: string;
  try {
    const value = await deps.read();
    if (value != null) {
      deps.remember(value);
      if (deps.throttle.onSuccess(deps.name)) {
        deps.info?.(`Config "${deps.name}" is readable again`);
      }
      return value;
    }
    reason = 'not found';
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error);
  }
  const fallback = deps.recall();
  if (deps.throttle.onFailure(deps.name, deps.now())) {
    deps.warn(
      `Config "${deps.name}" is unreadable (${reason}); using ${
        fallback !== undefined ? 'the last known value' : 'defaults'
      } until it is restored`,
    );
  }
  try {
    deps.onUnreadable?.();
  } catch {
    // a repair request must not fail the read
  }
  return fallback ?? null;
}

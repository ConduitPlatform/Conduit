/**
 * Runs `run` after triggers, at most one pass at a time. Triggers inside the quiet window
 * collapse into one pass, and two passes never start closer than `minIntervalMs`, so a
 * flapping link to core cannot cause a storm. A failing pass is retried with backoff until
 * it succeeds, a newer trigger arrives or `shouldStop` turns true. Never rejects.
 * Self-contained on purpose (tested without the rest of the package).
 */
export interface ReplaySchedulerDeps {
  run: () => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  shouldStop: () => boolean;
  quietMs: number;
  minIntervalMs: number;
  retryDelayMs: (failedAttempts: number) => number;
  /**
   * Extra delay (0..n ms) added to each pass's wait, so the replicas of a module that
   * all noticed the same core rollout do not announce at the same instant.
   */
  jitterMs?: () => number;
  /** the first failure of a pass; later retries of it are silent */
  onError?: (err: unknown) => void;
  /** a pass succeeded after failing */
  onRecovered?: (failedAttempts: number) => void;
}

export interface ReplayScheduler {
  trigger(): void;
  /** Stops for good: a pass in flight finishes, nothing new starts. */
  cancel(): void;
  /** Resolves when no pass is running or pending. */
  idle(): Promise<void>;
}

export function createReplayScheduler(deps: ReplaySchedulerDeps): ReplayScheduler {
  let pending = false;
  let cancelled = false;
  let running = false;
  let current: Promise<void> = Promise.resolve();
  let lastStart = Number.NEGATIVE_INFINITY;
  const stopped = () => cancelled || deps.shouldStop();

  const pass = async () => {
    // reset in a finally of the same function: no trigger can slip in between the last
    // check of `pending` and `running` turning false
    try {
      while (pending && !stopped()) {
        await deps.sleep(
          Math.max(deps.quietMs, lastStart + deps.minIntervalMs - deps.now()) +
            (deps.jitterMs?.() ?? 0),
        );
        if (stopped()) return;
        pending = false;
        lastStart = deps.now();
        let failures = 0;
        for (;;) {
          try {
            await deps.run();
            if (failures > 0) deps.onRecovered?.(failures);
            break;
          } catch (err) {
            if (failures === 0) deps.onError?.(err);
            failures++;
            await deps.sleep(deps.retryDelayMs(failures - 1));
            // a trigger that came meanwhile starts a fresh pass anyway
            if (stopped() || pending) break;
          }
        }
      }
    } finally {
      running = false;
    }
  };

  return {
    trigger() {
      if (stopped()) return;
      pending = true;
      if (running) return;
      running = true;
      current = pass().catch(() => {});
    },
    cancel() {
      cancelled = true;
    },
    idle() {
      return current;
    },
  };
}

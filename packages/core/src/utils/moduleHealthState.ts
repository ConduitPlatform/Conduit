/*
 * Decision logic of the service monitor, kept free of imports so it can be tested
 * without gRPC. "Serving" means: at least one replica behind the module's address
 * answers SERVING; a single bad result must not take a module down for everyone.
 */

export type MonitorConfig = {
  /** Time between the end of a monitor tick and the start of the next one. */
  intervalMs: number;
  /** Consecutive non-SERVING/failed results that lower a serving module. */
  failureThreshold: number;
  /** First delay between checks of a module that is down (doubles per failed check). */
  recheckInitMs: number;
  /** Number of doublings; the delay stops growing after this many failed rechecks. */
  recheckRetries: number;
  /** Upper bound of the delay between checks of a module that is down. */
  recheckMaxMs: number;
  /** A module that has not answered a health check, registered or reported for this long is pruned. 0 disables pruning. */
  pruneAfterMs: number;
  /** Time between reconciliations of the registry with Redis state. 0 disables. */
  stateSyncIntervalMs: number;
  /** DEBUG__DISABLE_SERVICE_REMOVAL: modules are never lowered or pruned (checks still run). */
  disableRemoval: boolean;
};

export const CONFIRMATION_DELAY_MS = 250;
export const CONFIRMATION_DEADLINE_MS = 1000;
/** Added to a check's own deadline before the tracker stops waiting for the check. */
export const CHECK_GUARD_MARGIN_MS = 250;

/**
 * What one health check found. A module that answers NOT_SERVING (e.g. deactivated by
 * its config) is alive and must stay reachable for core's `setConfig` calls; only a
 * module that does not answer at all is a candidate for removal.
 */
export type CheckOutcome = 'serving' | 'not-serving' | 'no-answer';

type Env = Record<string, string | undefined>;

function intFrom(value: string | undefined, fallback: number, min: number) {
  const parsed = parseInt(value ?? '', 10);
  return Number.isNaN(parsed) || parsed < min ? fallback : parsed;
}

export function readMonitorConfig(env: Env): MonitorConfig {
  return {
    intervalMs: intFrom(env.SERVICE_MONITOR_INTERVAL_MS, 5000, 1),
    failureThreshold: intFrom(env.SERVICE_MONITOR_FAILURE_THRESHOLD, 3, 1),
    recheckInitMs: intFrom(env.SERVICE_RECONN_INIT_MS, 500, 1),
    recheckRetries: intFrom(env.SERVICE_RECONN_RETRIES, 10, 0),
    recheckMaxMs: intFrom(env.SERVICE_RECHECK_MAX_MS, 60_000, 1),
    pruneAfterMs: intFrom(env.SERVICE_PRUNE_AFTER_MS, 86_400_000, 0),
    stateSyncIntervalMs: intFrom(env.SERVICE_STATE_SYNC_INTERVAL_MS, 30_000, 0),
    disableRemoval: env.DEBUG__DISABLE_SERVICE_REMOVAL === 'true',
  };
}

/** Per-check deadline: a frozen module must not outlive its tick. */
export function checkDeadlineMs(intervalMs: number) {
  return Math.max(250, Math.min(intervalMs - 500, 3000));
}

export type ServingState = { serving: boolean; failures: number };
export type Transition = 'up' | 'down' | null;

/** Hysteresis: up on one SERVING result, down only after `threshold` failures in a row. */
export function applyCheckResult(
  prev: ServingState,
  serving: boolean,
  threshold: number,
): { next: ServingState; transition: Transition } {
  if (serving) {
    return {
      next: { serving: true, failures: 0 },
      transition: prev.serving ? null : 'up',
    };
  }
  const failures = prev.failures + 1;
  const down = prev.serving && failures >= threshold;
  return {
    next: { serving: prev.serving && !down, failures },
    transition: down ? 'down' : null,
  };
}

export type ReportDecision = 'raise' | 'confirm' | 'record-not-serving';

/**
 * What a registration or health probe may do. They never lower a serving module
 * directly: with several replicas behind one address, a starting replica reports
 * UNKNOWN while the others serve.
 */
export function decideReport(
  previouslyServing: boolean | undefined,
  reportedServing: boolean,
): ReportDecision {
  if (reportedServing) return 'raise';
  return previouslyServing ? 'confirm' : 'record-not-serving';
}

/**
 * Runs up to `attempts` quick checks, stopping at the first SERVING.
 * @returns `allDown` when every check was non-serving (the module may be lowered);
 * `answered` when at least one check got an answer, SERVING or not (the module is alive)
 */
export async function confirmNotServing(options: {
  attempts: number;
  delayMs: number;
  check: () => Promise<CheckOutcome>;
  sleep: (ms: number) => Promise<void>;
}): Promise<{ allDown: boolean; answered: boolean }> {
  let answered = false;
  for (let attempt = 0; attempt < options.attempts; attempt++) {
    if (attempt > 0) await options.sleep(options.delayMs);
    let outcome: CheckOutcome = 'no-answer';
    try {
      outcome = await options.check();
    } catch {
      // a failed check is a non-serving result
    }
    if (outcome !== 'no-answer') answered = true;
    if (outcome === 'serving') return { allDown: false, answered };
  }
  return { allDown: true, answered };
}

/**
 * Delay until the next check. A module that is up (or has not failed `failureThreshold`
 * times yet) is checked on every tick; once it is down the delay doubles from
 * `recheckInitMs`, at most `recheckRetries` times, and never exceeds `recheckMaxMs`.
 */
export function recheckDelayMs(
  failures: number,
  config: Pick<
    MonitorConfig,
    'failureThreshold' | 'recheckInitMs' | 'recheckRetries' | 'recheckMaxMs'
  >,
) {
  if (failures < config.failureThreshold) return 0;
  const doublings = Math.min(failures - config.failureThreshold, config.recheckRetries);
  return Math.min(config.recheckInitMs * 2 ** doublings, config.recheckMaxMs);
}

/** Only a module that gave no sign of life for the whole period is pruned. */
export function shouldPrune(options: {
  serving: boolean;
  lastSeenAlive: number;
  now: number;
  pruneAfterMs: number;
}) {
  return (
    options.pruneAfterMs > 0 &&
    !options.serving &&
    options.now - options.lastSeenAlive >= options.pruneAfterMs
  );
}

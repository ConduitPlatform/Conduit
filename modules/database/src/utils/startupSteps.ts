export interface StartupStep {
  name: string;
  run: (signal: AbortSignal) => Promise<void>;
}

export interface StartupLogger {
  log: (message: string) => void;
  warn: (message: string) => void;
  /** Progress lines of a start that goes well (lock taken, step done). */
  info?: (message: string) => void;
}

/**
 * Acquires the distributed lock (waiting a short, bounded time for contention),
 * runs `fn` while holding it with the lease auto-extended, then releases it.
 * Rejects when the lock could not be acquired. `fn` is never started without the lock.
 */
export type RunWithLock = (fn: (signal: AbortSignal) => Promise<void>) => Promise<void>;

export interface RunStartupStepsOptions {
  steps: StartupStep[];
  /** Undefined when no lock backend exists (state manager missing). */
  runWithLock?: RunWithLock;
  /** True when a failed acquisition only means "someone else holds the lock". */
  isContention: (error: unknown) => Promise<boolean> | boolean;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  logger: StartupLogger;
  /** Total time spent trying to get the lock before running the steps anyway. */
  waitBudgetMs: number;
  /** One acquisition attempt that takes longer (Redis down, commands queue) is abandoned. */
  attemptTimeoutMs: number;
  retryDelayMs: number;
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function runSteps(
  steps: StartupStep[],
  signal: AbortSignal,
  logger: StartupLogger,
  now: () => number,
): Promise<void> {
  for (const step of steps) {
    const startedAt = now();
    await step.run(signal);
    logger.info?.(`Startup step "${step.name}" done in ${now() - startedAt}ms`);
    if (signal.aborted) {
      // The steps are idempotent, so finishing without the lease is safe; it can
      // at worst overlap with another instance's run.
      logger.warn(
        `Startup lock lease was lost during "${step.name}"; continuing (steps are idempotent)`,
      );
    }
  }
}

type AttemptResult = 'done' | 'retry';

async function attempt(
  o: RunStartupStepsOptions,
  runWithLock: RunWithLock,
  attemptNo: number,
  attemptTimeoutMs: number,
  waitStartedAt: number,
): Promise<AttemptResult> {
  let acquired = false;
  let abandoned = false;
  let stepsFinished = false;
  let onAcquired!: () => void;
  const acquiredP = new Promise<void>(resolve => {
    onAcquired = resolve;
  });

  const settled = runWithLock(async signal => {
    // An abandoned attempt that gets the lock late must not run anything.
    if (abandoned) return;
    acquired = true;
    onAcquired();
    const waitedMs = o.now() - waitStartedAt;
    o.logger.info?.(
      waitedMs > 0
        ? `Startup lock acquired after waiting ${waitedMs}ms`
        : 'Startup lock acquired',
    );
    await runSteps(o.steps, signal, o.logger, o.now);
    stepsFinished = true;
  }).then(
    () => ({ failed: false as const }),
    (error: unknown) => ({ failed: true as const, error }),
  );

  const first = await Promise.race([
    acquiredP.then(() => 'acquired' as const),
    settled.then(() => 'settled' as const),
    o.sleep(attemptTimeoutMs).then(() => 'timeout' as const),
  ]);

  if (acquired) {
    const result = await settled;
    if (!result.failed) return 'done';
    if (stepsFinished) {
      // Only releasing the lock failed (it may have expired or Redis went away).
      o.logger.warn(
        `Startup steps completed but releasing the startup lock failed: ${errorMessage(result.error)}`,
      );
      return 'done';
    }
    throw result.error;
  }

  if (first === 'timeout') {
    abandoned = true;
    o.logger.warn(
      `Attempt ${attemptNo} to acquire the startup lock did not answer within ${attemptTimeoutMs}ms (is Redis reachable?)`,
    );
    return 'retry';
  }

  const result = await settled;
  if (result.failed) {
    let contention = false;
    try {
      contention = await o.isContention(result.error);
    } catch {
      contention = false;
    }
    if (contention) {
      o.logger.log('Startup lock is held by another database instance; waiting');
    } else {
      o.logger.warn(
        `Could not acquire the startup lock (attempt ${attemptNo}): ${errorMessage(result.error)}`,
      );
    }
  }
  return 'retry';
}

/**
 * Runs the startup steps (migrations, system schema sync, index creation) on every
 * start, one instance at a time. An instance that cannot get the lock within the wait
 * budget (holder is slow, Redis is down) runs the steps without it: they are
 * idempotent, so the cost of a rare overlap is bounded, while skipping them would
 * leave the database out of date. A failing step propagates to the caller.
 */
export async function runStartupSteps(o: RunStartupStepsOptions): Promise<void> {
  const { runWithLock } = o;
  if (!runWithLock) {
    o.logger.warn('Distributed lock unavailable; running startup steps without it');
    await runSteps(o.steps, new AbortController().signal, o.logger, o.now);
    return;
  }
  const waitStartedAt = o.now();
  const deadline = waitStartedAt + o.waitBudgetMs;
  for (let attemptNo = 1; ; attemptNo++) {
    // Neither an attempt nor the pause between attempts may run past the deadline,
    // otherwise the unlocked fallback starts later than the documented budget.
    const attemptTimeout = Math.min(o.attemptTimeoutMs, deadline - o.now());
    if (
      (await attempt(o, runWithLock, attemptNo, attemptTimeout, waitStartedAt)) === 'done'
    ) {
      return;
    }
    const remaining = deadline - o.now();
    if (remaining <= 0) break;
    await o.sleep(Math.min(o.retryDelayMs, remaining));
    if (o.now() >= deadline) break;
  }
  o.logger.warn(
    `Could not acquire the startup lock within ${o.waitBudgetMs}ms; running startup steps without it (they are idempotent)`,
  );
  await runSteps(o.steps, new AbortController().signal, o.logger, o.now);
}

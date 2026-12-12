export type ShutdownSignal = 'SIGTERM' | 'SIGINT';

export interface ShutdownDeps {
  /** flips readiness/`""` to NOT_SERVING; RPCs keep being served */
  beginShutdown: () => void;
  /** time orchestrators get to stop routing new connections here; 0 skips it */
  drainMs: () => number;
  /** interactive terminal (local dev Ctrl-C): nobody is routing to us, skip the drain */
  isInteractive: () => boolean;
  /** total budget for stopping the server plus running the hooks */
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  hooks: () => (() => void | Promise<void>)[];
  /** GOAWAY, then resolves once in-flight calls finished */
  tryShutdownServer: () => Promise<void>;
  forceShutdownServer: () => void;
  exit: (code: number) => void;
  log: { warn: (msg: string) => void; error: (msg: string) => void };
}

type RaceResult = 'done' | 'timeout' | 'error';

async function raceTimeout(
  work: Promise<unknown>,
  ms: number,
  sleep: (ms: number) => Promise<void>,
  onError: (err: unknown) => void,
): Promise<RaceResult> {
  const timeout = sleep(ms).then(() => 'timeout' as const);
  const done = work.then(
    () => 'done' as const,
    err => {
      onError(err);
      return 'error' as const;
    },
  );
  return Promise.race([done, timeout]);
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The server stop gets at most this share of the budget, the hooks keep the rest. */
export function serverStopBudgetMs(timeoutMs: number): number {
  return Math.floor((timeoutMs * 2) / 3);
}

/**
 * SIGTERM/SIGINT sequencing. The first signal runs the shutdown once, the second one
 * exits immediately. `handleSignal` never rejects and always ends in `exit`.
 *
 * Order: mark (health NOT_SERVING) -> drain while still serving -> tryShutdown
 * (GOAWAY, in-flight calls finish; forced when it overruns) -> hooks, strictly after the
 * server stopped. Core is deliberately not told: it notices through its own checks, and
 * a push could make the SDK re-register this replica.
 */
export function createShutdownController(deps: ShutdownDeps) {
  let started = false;

  async function shutdown(signal: ShutdownSignal): Promise<void> {
    try {
      deps.beginShutdown();
    } catch (err) {
      deps.log.error(`Shutdown: failed to mark module as shutting down: ${errText(err)}`);
    }
    // SIGINT is what a developer's Ctrl-C and pm2 send; neither has a load balancer to wait for
    if (signal !== 'SIGINT' && !deps.isInteractive()) {
      const drain = deps.drainMs();
      if (drain > 0) await deps.sleep(drain);
    }

    const stopStart = deps.now();
    const serverBudget = serverStopBudgetMs(deps.timeoutMs);
    let attempt: Promise<void>;
    try {
      attempt = deps.tryShutdownServer();
    } catch (err) {
      attempt = Promise.reject(err);
    }
    const result = await raceTimeout(attempt, serverBudget, deps.sleep, err =>
      deps.log.warn(`Graceful gRPC shutdown failed: ${errText(err)}`),
    );
    if (result === 'timeout') {
      deps.log.warn(
        `gRPC server did not stop within ${serverBudget}ms, forcing shutdown`,
      );
    }
    if (result !== 'done') {
      try {
        deps.forceShutdownServer();
      } catch (err) {
        deps.log.warn(`Forced gRPC shutdown failed: ${errText(err)}`);
      }
    }

    // the hooks tear down what the server's handlers may still have been using
    const hooksBudget = Math.max(
      deps.timeoutMs - (deps.now() - stopStart),
      Math.ceil(deps.timeoutMs / 3),
    );
    const runHooks = Promise.all(
      deps.hooks().map(hook =>
        Promise.resolve()
          .then(hook)
          .catch(err => {
            deps.log.error(`Shutdown hook failed: ${errText(err)}`);
          }),
      ),
    );
    const hooksResult = await raceTimeout(runHooks, hooksBudget, deps.sleep, () => {});
    if (hooksResult === 'timeout') {
      deps.log.warn(`Shutdown hooks did not finish within ${hooksBudget}ms, abandoning`);
    }
  }

  return {
    async handleSignal(signal: ShutdownSignal): Promise<void> {
      if (started) {
        deps.exit(signal === 'SIGINT' ? 130 : 143);
        return;
      }
      started = true;
      try {
        await shutdown(signal);
      } catch (err) {
        deps.log.error(`Shutdown failed: ${errText(err)}`);
      } finally {
        deps.exit(signal === 'SIGINT' ? 130 : 0);
      }
    },
  };
}

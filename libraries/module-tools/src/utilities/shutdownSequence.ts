export interface ShutdownDeps {
  /** flips readiness/`""` to NOT_SERVING and makes own RPCs answer UNAVAILABLE */
  beginShutdown: () => void;
  /** tells core about the NOT_SERVING state (fire and forget) */
  pushHealth: () => void;
  /** time for peers and probes to notice before the server stops; 0 skips it */
  drainMs: () => number;
  /** upper bound for stopping the server and for running the hooks */
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  hooks: () => (() => void | Promise<void>)[];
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

/**
 * SIGTERM/SIGINT sequencing. The first signal runs the shutdown once, the second one
 * exits immediately. `handleSignal` never rejects and always ends in `exit`.
 */
export function createShutdownController(deps: ShutdownDeps) {
  let started = false;

  async function shutdown(): Promise<void> {
    try {
      deps.beginShutdown();
    } catch (err) {
      deps.log.error(`Shutdown: failed to mark module as shutting down: ${errText(err)}`);
    }
    try {
      deps.pushHealth();
    } catch (err) {
      deps.log.warn(`Shutdown: failed to report NOT_SERVING to core: ${errText(err)}`);
    }
    const drain = deps.drainMs();
    if (drain > 0) await deps.sleep(drain);

    const runHooks = (async () => {
      const results = await Promise.all(
        deps.hooks().map(hook =>
          Promise.resolve()
            .then(hook)
            .then(
              () => true,
              err => {
                deps.log.error(`Shutdown hook failed: ${errText(err)}`);
                return false;
              },
            ),
        ),
      );
      return results;
    })();
    const hooksResult = raceTimeout(runHooks, deps.timeoutMs, deps.sleep, () => {}).then(
      r => {
        if (r === 'timeout') deps.log.warn('Shutdown hooks timed out, continuing');
      },
    );

    const stopServer = (async () => {
      let attempt: Promise<void>;
      try {
        attempt = deps.tryShutdownServer();
      } catch (err) {
        attempt = Promise.reject(err);
      }
      const result = await raceTimeout(attempt, deps.timeoutMs, deps.sleep, err =>
        deps.log.warn(`Graceful gRPC shutdown failed: ${errText(err)}`),
      );
      if (result === 'timeout') {
        deps.log.warn(
          `gRPC server did not stop within ${deps.timeoutMs}ms, forcing shutdown`,
        );
      }
      if (result !== 'done') {
        try {
          deps.forceShutdownServer();
        } catch (err) {
          deps.log.warn(`Forced gRPC shutdown failed: ${errText(err)}`);
        }
      }
    })();

    await Promise.all([hooksResult, stopServer]);
  }

  return {
    async handleSignal(signal: 'SIGTERM' | 'SIGINT'): Promise<void> {
      if (started) {
        deps.exit(signal === 'SIGINT' ? 130 : 143);
        return;
      }
      started = true;
      try {
        await shutdown();
      } catch (err) {
        deps.log.error(`Shutdown failed: ${errText(err)}`);
      } finally {
        deps.exit(0);
      }
    },
  };
}

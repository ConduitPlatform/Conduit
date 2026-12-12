/**
 * Core's shutdown sequence, as the dependencies for module-tools' createShutdownController
 * (wired in shutdown.ts). This file has no runtime imports so that its tests can load it
 * through node's type stripping; ShutdownDeps below mirrors the module-tools interface.
 *
 * Order: readiness NOT_SERVING -> drain (still serving everything) -> stop background
 * work that writes state -> gRPC tryShutdown (GOAWAY, in-flight calls finish; forced
 * after 2/3 of the budget) -> admin HTTP -> Redis/bus, strictly last. Core does not
 * deregister modules or clear state: another replica, or this one after a restart,
 * relies on it.
 */
export interface ShutdownDeps {
  beginShutdown: () => void;
  drainMs: () => number;
  isInteractive: () => boolean;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  hooks: () => (() => void | Promise<void>)[];
  tryShutdownServer: () => Promise<void>;
  forceShutdownServer: () => void;
  exit: (code: number) => void;
  log: { warn: (msg: string) => void; error: (msg: string) => void };
}

export interface CoreShutdownOps {
  /** `readiness` answers NOT_SERVING from now on; `""` and `liveness` are unchanged. */
  markShuttingDown: () => void;
  /** Core finished bootstrap and recovery: only then is someone routing to it to drain. */
  isReady: () => boolean;
  /** Everything that writes state in the background; must not throw for a stopped part. */
  stopBackground: () => void;
  tryShutdownGrpc: () => Promise<void>;
  forceShutdownGrpc: () => void;
  /** Stops accepting, lets in-flight requests finish within `budgetMs`, then destroys. */
  closeHttp: (budgetMs: number) => Promise<void>;
  /** Bus and state connections; bounded by the caller's budget. */
  quitRedis: () => Promise<void>;
  drainMs: number;
  timeoutMs: number;
  isInteractive: () => boolean;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  exit: (code: number) => void;
  log: { warn: (msg: string) => void; error: (msg: string) => void };
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The time a Redis quit gets after the HTTP server, so it is never starved. */
const REDIS_RESERVE_MS = 1000;

/**
 * Budget for closing the HTTP server: what the controller leaves the hooks (the same
 * formula as its own: the unused part of the total, at least a third of it), minus a
 * reserve for the Redis quit.
 */
export function httpCloseBudgetMs(timeoutMs: number, sinceStopStartedMs: number): number {
  const hooksBudget = Math.max(timeoutMs - sinceStopStartedMs, Math.ceil(timeoutMs / 3));
  return Math.max(hooksBudget - REDIS_RESERVE_MS, Math.floor(hooksBudget / 2));
}

export function buildCoreShutdownDeps(ops: CoreShutdownOps): ShutdownDeps {
  let stopStartedAt = ops.now();
  return {
    beginShutdown: ops.markShuttingDown,
    // a signal during bootstrap exits promptly: nobody routes to a core that never was ready
    drainMs: () => (ops.isReady() ? ops.drainMs : 0),
    isInteractive: ops.isInteractive,
    timeoutMs: ops.timeoutMs,
    sleep: ops.sleep,
    now: ops.now,
    tryShutdownServer: async () => {
      stopStartedAt = ops.now();
      // after the drain, before the server stops: nothing may lower modules, prune or
      // write state while the replacement core takes over
      try {
        ops.stopBackground();
      } catch (err) {
        ops.log.error(`Shutdown: stopping background work failed: ${errText(err)}`);
      }
      await ops.tryShutdownGrpc();
    },
    forceShutdownServer: ops.forceShutdownGrpc,
    hooks: () => [
      async () => {
        try {
          await ops.closeHttp(
            httpCloseBudgetMs(ops.timeoutMs, ops.now() - stopStartedAt),
          );
        } catch (err) {
          ops.log.warn(`Closing the HTTP server failed: ${errText(err)}`);
        }
        // last: the handlers and sockets above may still use Redis
        try {
          await ops.quitRedis();
        } catch (err) {
          ops.log.warn(`Closing Redis connections failed: ${errText(err)}`);
        }
      },
    ],
    exit: ops.exit,
    log: ops.log,
  };
}

export interface ClosableHttpServer {
  close(callback?: (err?: Error) => void): unknown;
  closeIdleConnections?(): void;
  closeAllConnections?(): void;
}

/**
 * Stops accepting at once and closes idle keep-alive connections; requests in flight get
 * `budgetMs` to finish, then every remaining connection is destroyed. Never rejects.
 * @returns 'closed' when the server stopped by itself, 'forced' when connections had to be destroyed
 */
export async function closeHttpServer(
  server: ClosableHttpServer,
  budgetMs: number,
  sleep: (ms: number) => Promise<void>,
): Promise<'closed' | 'forced'> {
  const closed = new Promise<'closed'>(resolve => {
    try {
      // ERR_SERVER_NOT_RUNNING (never listened, or already closed) is as good as closed
      server.close(() => resolve('closed'));
    } catch {
      resolve('closed');
    }
  });
  try {
    server.closeIdleConnections?.();
  } catch {
    // best effort
  }
  const result = await Promise.race([
    closed,
    sleep(budgetMs).then(() => 'forced' as const),
  ]);
  if (result === 'forced') {
    try {
      server.closeAllConnections?.();
    } catch {
      // best effort
    }
  }
  return result;
}

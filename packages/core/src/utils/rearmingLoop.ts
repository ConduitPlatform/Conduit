export interface RearmingLoopDeps {
  /** One run; the next is armed only after it settled, so runs never overlap. */
  run: () => Promise<unknown>;
  intervalMs: number;
  onError: (error: unknown) => void;
  /** Test hooks; default to unref'd timers (a pending run must not keep the process alive). */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
}

/**
 * A periodic job that re-arms itself after each run. `stop` is final: a pending timer is
 * cleared, a timer that already fired (but whose callback did not start yet) does nothing,
 * and a run that is in flight does not re-arm. Unref'd timers alone are not enough for
 * shutdown: the process stays alive while gRPC drains, and the timers would keep firing.
 */
export function createRearmingLoop(deps: RearmingLoopDeps) {
  const setTimer =
    deps.setTimer ??
    ((fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms);
      timer.unref();
      return timer;
    });
  const clearTimer =
    deps.clearTimer ?? ((timer: unknown) => clearTimeout(timer as never));
  let timer: unknown;
  let started = false;
  let stopped = false;

  const arm = () => {
    if (stopped) return;
    timer = setTimer(() => {
      timer = undefined;
      if (stopped) return;
      let running: Promise<unknown>;
      try {
        running = Promise.resolve(deps.run());
      } catch (error) {
        running = Promise.reject(error);
      }
      running
        .catch(error => {
          try {
            deps.onError(error);
          } catch {
            // reporting must not end the loop
          }
        })
        .finally(arm);
    }, deps.intervalMs);
  };

  return {
    /** Idempotent; does nothing after `stop`. */
    start() {
      if (started || stopped) return;
      started = true;
      arm();
    },
    stop() {
      stopped = true;
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
    },
    get stopped() {
      return stopped;
    },
  };
}

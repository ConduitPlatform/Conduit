type Emitter = {
  on: (event: string, listener: (serving: boolean) => void) => unknown;
  removeListener: (event: string, listener: (serving: boolean) => void) => unknown;
};

/**
 * Turns the periodic "module-connection-update" events into "retry now" signals for
 * retryUntilSuccess. The service monitor re-emits `true` on every health tick while
 * a module is serving, so only a not-serving -> serving transition may cut a backoff
 * short; waking on every `true` would keep the backoff from ever growing.
 *
 * One listener lives for the whole retry loop (not per wait), so that the last seen
 * state survives between waits and transitions during an attempt are not lost: such a
 * transition wakes the next wait immediately, even if that attempt had already seen
 * the database up: this costs at most one immediate retry. Call `dispose` once the loop is done.
 * Takes the emitter as a parameter so that this module has no runtime imports.
 */
export function createServingEdgeWakeUp(
  emitter: Emitter,
  event: string,
  initiallyServing: boolean,
) {
  let serving = initiallyServing;
  let pendingEdge = false;
  let wake: (() => void) | undefined;
  const listener = (next: boolean) => {
    const edge = next && !serving;
    serving = next;
    if (!edge) return;
    if (wake) wake();
    else pendingEdge = true;
  };
  emitter.on(event, listener);
  return {
    /** Pass as `retryNow` to retryUntilSuccess. */
    retryNow: (retry: () => void) => {
      wake = retry;
      if (pendingEdge) {
        pendingEdge = false;
        retry();
      }
      return () => {
        if (wake === retry) wake = undefined;
      };
    },
    dispose: () => {
      emitter.removeListener(event, listener);
      wake = undefined;
    },
  };
}

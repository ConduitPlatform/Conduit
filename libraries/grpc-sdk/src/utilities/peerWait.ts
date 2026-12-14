/** What one direct health check of a peer found. */
export type PeerCheckResult = 'serving' | 'not-serving' | 'unimplemented' | 'unreachable';

export interface PeerWaitDeps {
  /** core's flag for the peer (and a usable client): the cheap, in-memory part */
  flagUp: () => boolean;
  /** called on every change report for the peer; returns the way to unsubscribe */
  onFlagChange: (listener: () => void) => () => void;
  /** asks the peer itself (health service ""). May throw; a throw counts as unreachable */
  check: (signal: AbortSignal) => Promise<PeerCheckResult>;
  /** delays between rounds: the first, then longer ones up to a cap */
  nextDelayMs: () => number;
  resetDelay: () => void;
  /** wakes `fn` after `ms`; the returned function cancels it */
  setTimer?: (fn: () => void, ms: number) => () => void;
}

const defaultSetTimer = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

/**
 * Resolves once core reports the peer as serving AND the peer itself answers its own
 * health check with SERVING. Core's flag lags a restart by a few monitor intervals, and
 * a restarted peer refuses calls until it has registered, so the flag alone is not
 * "safe to call now". A peer that does not implement the health service at all
 * (very old images) counts as serving once core says so.
 *
 * `cancel` stops everything (timer, listener, an in-flight check); the promise then
 * never settles, like the plain event wait this replaces.
 */
export function waitForServingPeer(deps: PeerWaitDeps): {
  promise: Promise<boolean>;
  cancel: () => void;
} {
  const setTimer = deps.setTimer ?? defaultSetTimer;
  const abort = new AbortController();
  let cancelled = false;
  let wake: (() => void) | undefined;

  const unsubscribe = deps.onFlagChange(() => {
    // a change is a reason to look again right away, with a fresh delay
    deps.resetDelay();
    wake?.();
  });

  const pause = (ms: number) =>
    new Promise<void>(resolve => {
      const stop = setTimer(done, ms);
      function done() {
        stop();
        wake = undefined;
        resolve();
      }
      wake = done;
    });

  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    unsubscribe();
    abort.abort();
    wake?.();
  };

  const promise = (async () => {
    try {
      while (!cancelled) {
        if (deps.flagUp()) {
          let result: PeerCheckResult;
          try {
            result = await deps.check(abort.signal);
          } catch {
            result = 'unreachable';
          }
          if (cancelled) break;
          // core may have taken the flag back while the peer was being asked
          if ((result === 'serving' || result === 'unimplemented') && deps.flagUp()) {
            return true;
          }
        }
        await pause(deps.nextDelayMs());
      }
      return await new Promise<boolean>(() => {});
    } finally {
      cancel();
    }
  })();
  // cancelled waits stay pending; nothing here rejects
  return { promise, cancel };
}

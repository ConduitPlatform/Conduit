/**
 * Core's way to ask modules to announce their config schema and admin routes again
 * (`core:replay-requested`, payload: a random id of the request), for the cases where
 * the state lost or went back on something the modules may know better: they never
 * learn of it otherwise, as they re-register only after a new core instance id. The
 * router does the same for client routes with `router:started`. Modules without a
 * subscriber ignore it, and cores of earlier versions never publish it. Pure on
 * purpose (tested without the rest of the package).
 */
export const CORE_REPLAY_REQUESTED_CHANNEL = 'core:replay-requested';

export interface ReplayRequesterDeps {
  /** the AnnounceLimiter: one request per interval, a request in between is kept */
  limiter: {
    request(now: number): boolean;
    flush(now: number): boolean;
  };
  /** may throw or return a promise that rejects */
  publish: (channel: string, id: string) => unknown;
  newId: () => string;
  now: () => number;
  warn: (message: string) => void;
  /** a stopped core publishes nothing */
  isStopped?: () => boolean;
}

export function createReplayRequester(deps: ReplayRequesterDeps) {
  // never throws and never waits: it is called from the middle of the state sync
  const publish = () => {
    if (deps.isStopped?.()) return;
    const failed = (err: unknown) =>
      deps.warn(
        `Failed to ask the modules to register again: ${(err as Error)?.message ?? err}`,
      );
    try {
      Promise.resolve(deps.publish(CORE_REPLAY_REQUESTED_CHANNEL, deps.newId())).catch(
        failed,
      );
    } catch (err) {
      failed(err);
    }
  };
  return {
    /** the modules may know better than the copy held: ask them, at most once per interval */
    request() {
      if (deps.limiter.request(deps.now())) publish();
    },
    /** the end of a sync: a request made within the interval of the last one is made now */
    flush() {
      if (deps.limiter.flush(deps.now())) publish();
    },
  };
}

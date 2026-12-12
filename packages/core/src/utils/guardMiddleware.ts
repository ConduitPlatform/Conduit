type Next = (error?: unknown) => void;

export type GuardDeps = {
  throttle: { onFailure(name: string, now: number): boolean };
  now: () => number;
  log: (message: string) => void;
};

/**
 * Wraps an express middleware so that an exception (sync or async) is logged, throttled
 * per middleware and error type, before it is passed on to express: the generic error
 * handler answers INTERNAL_ERROR without saying what failed, and the cause would
 * otherwise be nowhere in the logs.
 */
export function guardMiddleware<Req, Res>(
  label: string,
  middleware: (req: Req, res: Res, next: Next) => unknown,
  deps: GuardDeps,
) {
  return function guarded(req: Req, res: Res, next: Next) {
    Promise.resolve()
      .then(() => middleware(req, res, next))
      .catch(error => {
        try {
          const name = error instanceof Error ? error.name : typeof error;
          if (deps.throttle.onFailure(`${label}:${name}`, deps.now())) {
            const detail =
              error instanceof Error ? (error.stack ?? error.message) : String(error);
            deps.log(`Request failed in ${label} middleware (answered 500): ${detail}`);
          }
        } catch {
          // logging must not hide the error from express
        }
        next(error);
      });
  };
}

/**
 * Runs `run` one at a time. A request made while a run is in progress does not start a
 * second one: it asks for exactly one more run after the current one, and every request
 * made meanwhile shares it. The returned promise settles with a run that STARTED after
 * the request was made, so what the caller was told about (a write, a bus message) is
 * visible to that run. A rejected run does not stop the next one.
 */
export function createSingleFlight<T>(run: () => Promise<T>): () => Promise<T> {
  interface Waiter {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (err: unknown) => void;
  }
  let running = false;
  let queued: Waiter | null = null;

  const launch = (): Promise<T> => {
    running = true;
    const current = Promise.resolve().then(run);
    const settled = () => {
      running = false;
      const next = queued;
      queued = null;
      if (next) launch().then(next.resolve, next.reject);
    };
    current.then(settled, settled);
    return current;
  };

  return () => {
    if (!running) return launch();
    if (!queued) {
      let resolve!: (value: T) => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      queued = { promise, resolve, reject };
    }
    return queued.promise;
  };
}

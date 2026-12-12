export interface WarningTimers {
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
}

const realTimers: WarningTimers = {
  setInterval: (fn, ms) => {
    const handle = setInterval(fn, ms);
    handle.unref();
    return handle;
  },
  clearInterval: handle => clearInterval(handle as NodeJS.Timeout),
};

/** Keeps waiting on `wait()` but calls `warn(elapsedMs)` every `intervalMs` until it settles. */
export async function waitWithPeriodicWarning<T>(
  wait: () => Promise<T>,
  intervalMs: number,
  warn: (elapsedMs: number) => void,
  timers: WarningTimers = realTimers,
): Promise<T> {
  let elapsed = 0;
  const handle = timers.setInterval(() => {
    elapsed += intervalMs;
    warn(elapsed);
  }, intervalMs);
  try {
    return await wait();
  } finally {
    timers.clearInterval(handle);
  }
}

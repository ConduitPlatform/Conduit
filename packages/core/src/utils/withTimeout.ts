export class TimeoutError extends Error {
  constructor(what: string, ms: number) {
    super(`${what} timed out after ${ms}ms`);
  }
}

/**
 * Bounds an operation that never settles while its peer is unreachable (Redis
 * commands queue forever during an outage). The operation itself is not cancelled.
 */
export function withTimeout<T>(what: string, op: () => Promise<T>, ms: number) {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(what, ms)), ms);
  });
  let pending: Promise<T>;
  try {
    pending = op();
  } catch (error) {
    clearTimeout(timer!);
    return Promise.reject(error);
  }
  // the loser must not become an unhandled rejection
  pending.catch(() => {});
  return Promise.race([pending, timeout]).finally(() => clearTimeout(timer));
}

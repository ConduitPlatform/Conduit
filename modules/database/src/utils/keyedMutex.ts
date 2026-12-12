export interface KeyedMutexOptions {
  /** Queued longer than this: `onSlowWait` is called once for that waiter. */
  slowWaitMs?: number;
  onSlowWait?: (key: string) => void;
}

/**
 * Serializes async work per key; different keys run in parallel. A rejected task
 * releases the key, and an idle key leaves no entry behind.
 *
 * Not re-entrant: a task must not wait on another task of the same key, it would
 * wait on itself forever.
 *
 * A waiter that is queued longer than `slowWaitMs` is reported once through
 * `onSlowWait`; it keeps waiting, the lock is never released on a timeout.
 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  constructor(private readonly options: KeyedMutexOptions = {}) {}

  async runExclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
    const queued = this.tails.has(key);
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>(resolve => {
      release = resolve;
    });
    // The tail never rejects, so waiters always proceed regardless of how the
    // previous task ended.
    const chained = previous.then(() => tail);
    this.tails.set(key, chained);
    const slowTimer =
      queued && this.options.onSlowWait && this.options.slowWaitMs
        ? this.startSlowTimer(key)
        : undefined;
    try {
      await previous;
    } finally {
      if (slowTimer) clearTimeout(slowTimer);
    }
    try {
      return await task();
    } finally {
      release();
      if (this.tails.get(key) === chained) {
        this.tails.delete(key);
      }
    }
  }

  private startSlowTimer(key: string) {
    const timer = setTimeout(() => {
      try {
        this.options.onSlowWait!(key);
      } catch {
        // a failing hook must not turn into an unhandled error in a timer
      }
    }, this.options.slowWaitMs);
    timer.unref?.();
    return timer;
  }

  /** Number of keys that currently hold or wait for the lock. */
  get size(): number {
    return this.tails.size;
  }
}

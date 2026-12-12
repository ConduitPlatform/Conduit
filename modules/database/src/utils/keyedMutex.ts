/**
 * Serializes async work per key; different keys run in parallel. A rejected task
 * releases the key, and an idle key leaves no entry behind.
 *
 * Not re-entrant: a task must not wait on another task of the same key, it would
 * wait on itself forever.
 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async runExclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>(resolve => {
      release = resolve;
    });
    // The tail never rejects, so waiters always proceed regardless of how the
    // previous task ended.
    const chained = previous.then(() => tail);
    this.tails.set(key, chained);
    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.tails.get(key) === chained) {
        this.tails.delete(key);
      }
    }
  }

  /** Number of keys that currently hold or wait for the lock. */
  get size(): number {
    return this.tails.size;
  }
}

/** Exponential delays: `initialMs`, doubling up to `maxMs`. */
export class Backoff {
  private current: number;

  constructor(
    private readonly initialMs: number,
    private readonly maxMs: number,
  ) {
    this.current = initialMs;
  }

  /** The delay to wait now; the following call returns a longer one. */
  next(): number {
    const delay = this.current;
    this.current = Math.min(this.current * 2, this.maxMs);
    return delay;
  }

  reset() {
    this.current = this.initialMs;
  }
}

/** Lets a message through at most once per `intervalMs`. */
export class LogThrottle {
  private last?: number;

  constructor(
    private readonly intervalMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  shouldLog(): boolean {
    const t = this.now();
    if (this.last !== undefined && t - this.last < this.intervalMs) return false;
    this.last = t;
    return true;
  }
}

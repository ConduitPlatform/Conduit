import { Backoff } from './backoff.js';

/** Allows one run at a time; further requests are refused until `release()`. */
export class SingleFlight {
  private running = false;

  get active() {
    return this.running;
  }

  /** @returns true if the caller now owns the flight and must `release()` it */
  acquire(): boolean {
    if (this.running) return false;
    this.running = true;
    return true;
  }

  release() {
    this.running = false;
  }
}

/**
 * Decides how long to wait before re-establishing a stream that ended, whether it
 * failed or the server closed it. A stream that stayed up for `stableMs` was healthy,
 * so its end starts the backoff over; one that ends right after opening (a server
 * that accepts and closes) is retried at a growing pace instead of in a tight loop.
 */
export class StreamRestartPolicy {
  private readonly backoff: Backoff;

  constructor(
    initialMs = 250,
    maxMs = 5000,
    private readonly stableMs = 10000,
  ) {
    this.backoff = new Backoff(initialMs, maxMs);
  }

  /** Whether a stream that was open for `livedMs` counts as having been healthy. */
  isStable(livedMs: number): boolean {
    return livedMs >= this.stableMs;
  }

  /** @param livedMs how long the ended stream was open */
  delayAfterEnd(livedMs: number): number {
    if (this.isStable(livedMs)) this.backoff.reset();
    return this.backoff.next();
  }
}

export interface AuthorizationDefinitionSyncOptions {
  /** Defines every authorization-enabled schema; rejects when any definition failed. */
  register: () => Promise<void>;
  /** The retry loop ends once authorization is gone; its next up-edge requests again. */
  isAvailable: () => boolean;
  sleep: (ms: number) => Promise<void>;
  onRegistered?: () => void;
  log: (message: string) => void;
  initialDelayMs?: number;
  maxDelayMs?: number;
}

/**
 * Registers authorization definitions without ever rejecting: a failure (authorization
 * unreachable) is logged and retried with a capped exponential backoff. Requests made
 * while a run is in flight join it, so one loop exists at a time.
 */
export class AuthorizationDefinitionSync {
  private running = false;
  private rerun = false;
  private registered = false;
  private loop?: Promise<void>;

  constructor(private readonly options: AuthorizationDefinitionSyncOptions) {}

  get isRegistered() {
    return this.registered;
  }

  /** Something was defined or created outside a pass: the registered state no longer holds. */
  invalidate() {
    this.registered = false;
    // a running pass may already have read its schemas
    if (this.running) this.rerun = true;
  }

  /** Ask for a registration pass; resolves when the loop that serves it ends. */
  request(): Promise<void> {
    if (this.running) {
      // a definition added after the running pass read its schemas needs another pass
      this.rerun = true;
      return this.loop ?? Promise.resolve();
    }
    this.running = true;
    this.loop = this.run().finally(() => {
      this.running = false;
      this.loop = undefined;
    });
    return this.loop;
  }

  private async run() {
    const { initialDelayMs = 1000, maxDelayMs = 30000 } = this.options;
    let delay = initialDelayMs;
    while (this.options.isAvailable()) {
      this.rerun = false;
      try {
        await this.options.register();
        if (this.rerun) continue;
        this.registered = true;
        this.options.onRegistered?.();
        return;
      } catch (err) {
        this.registered = false;
        this.options.log(
          `Registering authorization definitions failed, retrying in ${delay}ms: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      await this.options.sleep(delay);
      delay = Math.min(delay * 2, maxDelayMs);
    }
  }
}

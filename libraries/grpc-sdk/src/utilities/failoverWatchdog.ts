/** Default for REDIS_FAILOVER_CHECK_INTERVAL_MS. */
export const DEFAULT_FAILOVER_CHECK_INTERVAL_MS = 3000;

/**
 * Parses REDIS_FAILOVER_CHECK_INTERVAL_MS: unset/empty/invalid/negative gives the
 * default, `0` disables the watchdog.
 */
export function parseFailoverCheckInterval(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_FAILOVER_CHECK_INTERVAL_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_FAILOVER_CHECK_INTERVAL_MS;
  return Math.floor(n);
}

export type MasterObservation = {
  /** the master address changed since the last answer: reconnect the clients */
  reconnect: boolean;
  from?: string;
  to?: string;
  /** the sentinels just became unreachable (first failed check of an outage) */
  outageStarted: boolean;
  /** the sentinels answer again after an outage */
  outageEnded: boolean;
};

/**
 * Decides, per check, what a sentinel answer means. `answer` is the master address
 * (`host:port`) or `null` when no sentinel could be asked. Only a CHANGE of the address
 * between two answers asks for a reconnect: the first answer, the same answer, an
 * unreachable sentinel set, and failovers of other master groups (never asked for)
 * all ask for nothing. During an outage the last answer is kept, so the first answer
 * after it is compared with the one from before.
 */
export function createMasterWatch() {
  let last: string | undefined;
  let down = false;
  return {
    get last() {
      return last;
    },
    observe(answer: string | null): MasterObservation {
      if (answer === null) {
        const outageStarted = !down;
        down = true;
        return { reconnect: false, outageStarted, outageEnded: false };
      }
      const outageEnded = down;
      down = false;
      const from = last;
      last = answer;
      const reconnect = from !== undefined && from !== answer;
      return { reconnect, from, to: answer, outageStarted: false, outageEnded };
    },
  };
}

export type WatchedClient = {
  status: string;
  disconnect: (reconnect?: boolean) => void;
  /** ioredis' current socket; stale (destroyed or not connecting) between attempts */
  stream?: { connecting?: boolean; destroy: () => void };
};

/**
 * What to do with a client when the master moved. `ready`/`connect`: the socket points
 * at the old master. It is destroyed rather than `disconnect(true)`d: that sends a FIN
 * and waits `disconnectTimeout` (2s) for the peer to close, which a frozen master never
 * does; destroying is what a connection reset looks like to ioredis, which then
 * reconnects (commands in flight are resent, subscriptions restored) and re-resolves
 * the master through the sentinels. `connecting` with a socket still mid-handshake: the
 * SYN goes to the old address and would wait for `connectTimeout`; same treatment. Any
 * other state (`wait`, `reconnecting`, `connecting` while resolving, `close`, `end`)
 * resolves the master anew on its own or was closed on purpose, and `disconnect(true)`
 * there could end a client that is only resolving.
 */
export function reconnectAction(
  client: WatchedClient,
): 'disconnect' | 'destroy' | 'none' {
  const open =
    client.status === 'ready' ||
    client.status === 'connect' ||
    (client.status === 'connecting' && client.stream?.connecting === true);
  if (!open) return 'none';
  return client.stream ? 'destroy' : 'disconnect';
}

export type FailoverWatchdogDeps = {
  /** Resolves the master address, or throws when no sentinel could be asked. */
  resolve: () => Promise<string>;
  clients: () => Iterable<WatchedClient>;
  intervalMs: number;
  log: { warn: (message: string) => void; info: (message: string) => void };
  /** must not keep the process alive */
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
};

/**
 * Process-wide master watch for Sentinel setups. ioredis only leaves a master whose
 * sockets stay open (paused container, SIGSTOP, partition) when a command times out,
 * which `maxRetriesPerRequest: null` and blocking commands never do. This asks the
 * sentinels for the master of the configured name every `intervalMs` and, when the
 * address changed, reconnects every tracked client; ioredis then re-resolves the master
 * itself. It never throws and never overlaps two checks.
 */
export class FailoverWatchdog {
  private readonly watch = createMasterWatch();
  private handle: unknown;
  private stopped = true;
  private running = false;
  private readonly schedule: (fn: () => void, ms: number) => unknown;
  private readonly cancel: (handle: unknown) => void;

  constructor(private readonly deps: FailoverWatchdogDeps) {
    this.schedule =
      deps.schedule ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref();
        return t;
      });
    this.cancel = deps.cancel ?? (h => clearTimeout(h as NodeJS.Timeout));
  }

  get started() {
    return !this.stopped;
  }

  /** Idempotent. The first check runs at once, to learn the current master. */
  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.arm(0);
  }

  stop() {
    this.stopped = true;
    if (this.handle !== undefined) this.cancel(this.handle);
    this.handle = undefined;
  }

  private arm(ms: number) {
    if (this.stopped) return;
    this.handle = this.schedule(() => {
      this.handle = undefined;
      void this.tick();
    }, ms);
  }

  /** One check; exposed for tests. */
  async tick(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      let answer: string | null = null;
      let failure = '';
      try {
        answer = await this.deps.resolve();
      } catch (err) {
        failure = (err as Error)?.message ?? String(err);
      }
      if (this.stopped) return;
      const o = this.watch.observe(answer);
      if (o.outageStarted) {
        this.deps.log.warn(
          `Redis sentinels are unreachable (${failure}); keeping the current Redis ` +
            'connections and retrying every ' +
            `${this.deps.intervalMs}ms until they answer again`,
        );
      }
      if (o.outageEnded) this.deps.log.info('Redis sentinels are reachable again');
      if (o.reconnect) {
        let n = 0;
        for (const client of this.deps.clients()) {
          const action = reconnectAction(client);
          if (action === 'none') continue;
          try {
            if (action === 'destroy') client.stream!.destroy();
            else client.disconnect(true);
            n++;
          } catch {
            // a client that fails to disconnect is already closing
          }
        }
        this.deps.log.info(
          `Redis master changed from ${o.from} to ${o.to}; reconnecting ${n} client(s)`,
        );
      }
    } catch (err) {
      try {
        this.deps.log.warn(`Redis failover check failed: ${(err as Error)?.message}`);
      } catch {
        // logging must not break the watchdog
      }
    } finally {
      this.running = false;
      this.arm(this.deps.intervalMs);
    }
  }
}

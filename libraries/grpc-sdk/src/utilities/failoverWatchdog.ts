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

/**
 * `ip:port` (`[ip]:port` for IPv6) with IPv4-mapped IPv6 addresses (`::ffff:1.2.3.4`)
 * written as plain IPv4, so a socket's remote address and a looked-up address compare.
 */
export function normalizeEndpoint(
  address: string | undefined,
  port: number | string | undefined,
): string | undefined {
  if (!address || port === undefined || port === '') return undefined;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  const ip = mapped ? mapped[1] : address.toLowerCase();
  return ip.includes(':') ? `[${ip}]:${port}` : `${ip}:${port}`;
}

export type MasterObservation = {
  /** the master changed since the last answer: clients not on it must move */
  reconnect: boolean;
  from?: string;
  to?: string;
  /** the sentinels just became unreachable (first failed check of an outage) */
  outageStarted: boolean;
  /** the sentinels answer again after an outage */
  outageEnded: boolean;
};

/**
 * Decides, per check, what a sentinel answer means. `answer` is a key of the master
 * (its resolved endpoints, or the raw address when those are unknown) or `null` when no
 * sentinel could be asked. Only a CHANGE of the key between two answers is a change: the
 * first answer, the same answer, an unreachable sentinel set, and failovers of other
 * master groups (never asked for) are not. During an outage the last answer is kept.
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
  /** ioredis' counter of connection attempts: tells two attempts in one status apart */
  connectionEpoch?: number;
  /** ioredis' current socket; stale (destroyed or not connecting) between attempts */
  stream?: {
    connecting?: boolean;
    destroy: () => void;
    remoteAddress?: string;
    remotePort?: number;
  };
};

export type ClientView = {
  status: string;
  /** where the socket really points, when known */
  endpoint?: string;
  hasStream: boolean;
  /** the socket is still being connected (SYN sent) */
  dialing: boolean;
  /** how long the client has been in this status (this connection attempt) */
  msInState: number;
};

export function viewOf(client: WatchedClient, msInState: number): ClientView {
  const s = client.stream;
  return {
    status: client.status,
    endpoint:
      s && !s.connecting ? normalizeEndpoint(s.remoteAddress, s.remotePort) : undefined,
    hasStream: !!s,
    dialing: s?.connecting === true,
    msInState,
  };
}

export type ReconnectAction = 'disconnect' | 'destroy' | 'none';

/**
 * One check's decision per client: make every connected client be on the current master.
 *
 * `masterEndpoints` are the endpoints the sentinels' answer resolves to (`null`: not
 * resolvable, so nothing is known and nothing is done). With `comparable` false (NAT
 * mapping, where socket and sentinel addresses differ) only a change of the answer
 * counts and every open client is reconnected.
 *
 * Otherwise a client whose socket is not on the master is reconnected when the answer
 * changed, so clients ioredis already moved (killed master) and answers that merely
 * change form (`127.0.0.1` vs `localhost`) are left alone. A reconnect can land back on
 * the old master through a sentinel that lags: a socket to a frozen master connects but
 * its ready check never answers, and the answer no longer changes, so a client that
 * stays in `connect` for a whole interval while not on the master is moved again, as is
 * one still dialing after an interval. A client on the master is never touched by those
 * two rules: a slow or frozen current master is for the sentinels to replace.
 *
 * The socket is destroyed rather than `disconnect(true)`d: that sends a FIN and waits
 * `disconnectTimeout` (2s) for a peer that a frozen master never closes. Destroying looks
 * like a connection reset to ioredis, which reconnects (commands in flight are resent,
 * subscriptions restored) through the sentinels. `wait`, `reconnecting`, `connecting`
 * while resolving, `close` and `end` resolve anew or were closed on purpose, and
 * `disconnect(true)` there could end a client that is only resolving.
 */
export function decideReconnects(input: {
  masterEndpoints: ReadonlySet<string> | null;
  comparable: boolean;
  answerChanged: boolean;
  intervalMs: number;
  clients: ClientView[];
}): ReconnectAction[] {
  const { masterEndpoints, comparable, answerChanged, intervalMs } = input;
  return input.clients.map(c => {
    const open =
      c.status === 'ready' ||
      c.status === 'connect' ||
      (c.status === 'connecting' && c.dialing);
    if (!open) return 'none';
    const act: ReconnectAction = c.hasStream ? 'destroy' : 'disconnect';
    if (!comparable) return answerChanged ? act : 'none';
    if (masterEndpoints === null) return 'none';
    if (c.status === 'connecting') {
      return answerChanged || c.msInState >= intervalMs ? act : 'none';
    }
    const onMaster = c.endpoint !== undefined && masterEndpoints.has(c.endpoint);
    if (onMaster) return 'none';
    if (answerChanged) return act;
    return c.status === 'connect' && c.msInState >= intervalMs ? act : 'none';
  });
}

export type FailoverWatchdogDeps = {
  /** Resolves the master address `host:port`, or throws when it cannot be determined. */
  resolve: () => Promise<string>;
  /**
   * The endpoints (`normalizeEndpoint` form) `address` resolves to, `null` when that
   * fails. Absent when socket and sentinel addresses cannot be compared.
   */
  lookup?: (address: string) => Promise<string[] | null>;
  clients: () => Iterable<WatchedClient>;
  /** called for a client the watchdog is about to move */
  onReconnect?: (client: WatchedClient) => void;
  intervalMs: number;
  log: { warn: (message: string) => void; info: (message: string) => void };
  now?: () => number;
  /** must not keep the process alive */
  schedule?: (fn: () => void, ms: number) => unknown;
  cancel?: (handle: unknown) => void;
};

/**
 * Process-wide master watch for Sentinel setups. ioredis only leaves a master whose
 * sockets stay open (paused container, SIGSTOP, partition) when a command times out,
 * which `maxRetriesPerRequest: null` and blocking commands never do. Every `intervalMs`
 * this asks the sentinels for the master of the configured name and makes every tracked
 * client be on it (see `decideReconnects`); ioredis re-resolves the master itself on
 * reconnect. It never throws and never overlaps two checks.
 */
export class FailoverWatchdog {
  private readonly watch = createMasterWatch();
  private handle: unknown;
  private stopped = true;
  private running = false;
  private readonly states = new WeakMap<object, { key: string; since: number }>();
  private readonly schedule: (fn: () => void, ms: number) => unknown;
  private readonly cancel: (handle: unknown) => void;
  private readonly now: () => number;

  constructor(private readonly deps: FailoverWatchdogDeps) {
    this.now = deps.now ?? Date.now;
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

  private msInState(client: WatchedClient): number {
    const now = this.now();
    const key = `${client.status}/${client.connectionEpoch ?? ''}`;
    const prev = this.states.get(client);
    if (!prev || prev.key !== key) {
      this.states.set(client, { key, since: now });
      return 0;
    }
    return now - prev.since;
  }

  /** One check; exposed for tests. */
  async tick(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      await this.check();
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

  private async check(): Promise<void> {
    const { address, failure, endpoints } = await this.readMaster();
    if (this.stopped) return;
    const key = endpoints ? [...endpoints].sort().join(',') : address;
    const o = this.watch.observe(key);
    if (o.outageStarted) {
      this.deps.log.warn(
        `Cannot get the Redis master from the sentinels (${failure}); keeping the ` +
          `current Redis connections and retrying every ${this.deps.intervalMs}ms ` +
          'until they answer again',
      );
    }
    if (o.outageEnded) this.deps.log.info('Redis sentinels answer again');
    if (address === null) return;
    const n = this.reconnectStale(endpoints, o.reconnect);
    if (n > 0) {
      this.deps.log.info(
        `Redis master is ${o.to ?? address}${o.reconnect ? ` (was ${o.from})` : ''}; ` +
          `reconnected ${n} client(s) that were not connected to it`,
      );
    }
  }

  /** The master the sentinels name and, when a lookup is set, its endpoints. */
  private async readMaster(): Promise<{
    address: string | null;
    failure: string;
    endpoints: string[] | null;
  }> {
    let address: string | null = null;
    let failure = '';
    try {
      address = await this.deps.resolve();
    } catch (err) {
      failure = (err as Error)?.message ?? String(err);
    }
    let endpoints: string[] | null = null;
    if (address !== null && this.deps.lookup) {
      try {
        endpoints = await this.deps.lookup(address);
      } catch {
        endpoints = null;
      }
    }
    return { address, failure, endpoints };
  }

  /** Reconnects the clients that are not on the master; returns how many it reconnected. */
  private reconnectStale(endpoints: string[] | null, answerChanged: boolean): number {
    const clients = [...this.deps.clients()];
    const actions = decideReconnects({
      masterEndpoints: endpoints ? new Set(endpoints) : null,
      comparable: !!this.deps.lookup,
      answerChanged,
      intervalMs: this.deps.intervalMs,
      clients: clients.map(c => viewOf(c, this.msInState(c))),
    });
    let n = 0;
    clients.forEach((client, i) => {
      const action = actions[i];
      if (action === 'none') return;
      try {
        this.deps.onReconnect?.(client);
        if (action === 'destroy') client.stream!.destroy();
        else client.disconnect(true);
        n++;
      } catch {
        // a client that fails to disconnect is already closing
      }
    });
    return n;
  }
}

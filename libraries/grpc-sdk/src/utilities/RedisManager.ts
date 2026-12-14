import { Cluster, ClusterOptions, Redis, RedisOptions } from 'ioredis';
import { getLogger } from './GrpcSdkContext.js';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import {
  FailoverWatchdog,
  normalizeEndpoint,
  WatchedClient,
  parseFailoverCheckInterval,
} from './failoverWatchdog.js';

type RedisClusterDetails = {
  nodes: { host: string; port: number }[];
  options: ClusterOptions;
};
type RedisDetails = RedisOptions | RedisClusterDetails;

function isCluster(details: unknown): details is RedisClusterDetails {
  return !!details && Object.prototype.hasOwnProperty.call(details, 'nodes');
}

/** TCP keep-alive idle time given to standalone/Sentinel clients unless configured. */
export const DEFAULT_REDIS_KEEP_ALIVE_MS = 10_000;

/**
 * Connection defaults for standalone and Sentinel configs; any value present in the
 * config (including `false`/`0`) wins. Cluster configs must not go through this.
 *
 * - `keepAlive`: lets the kernel notice a dead peer (host loss, partition). It does not
 *   help against a frozen process, whose kernel still acknowledges probes; Sentinel
 *   setups get the `FailoverWatchdog` for that. In ioredis any number, `0` included,
 *   enables keep-alive (`0` with the OS default delay); only `false` disables it.
 *
 * `failoverDetector` is deliberately not defaulted (an operator may still pass it in
 * `REDIS_CONFIG`): it reconnects on ANY `+switch-master`, whatever the master name, and
 * its sentinel connections have no error listener.
 * There is also no `commandTimeout` default: it would fail blocking commands (BullMQ
 * workers' BZPOPMIN, XREAD BLOCK) and idle subscriber connections.
 */
export function withRedisConnectionDefaults(options: RedisOptions): RedisOptions {
  return {
    ...options,
    keepAlive: options.keepAlive ?? DEFAULT_REDIS_KEEP_ALIVE_MS,
  };
}

/**
 * Asks the sentinels for the master's address (`host:port`), through one connection that
 * is reused while its sentinel answers (so two sentinels that disagree during a failover
 * cannot make the answer flap) and replaced when it fails. Throws when no sentinel could
 * answer. The connection has an error listener, never retries by itself and does not keep
 * the process alive. Timeouts follow `connectTimeout`/`sentinelCommandTimeout`.
 */
export function createSentinelMasterResolver(options: RedisOptions): {
  resolve: () => Promise<string>;
  close: () => void;
} {
  const sentinels = options.sentinels ?? [];
  let current = 0;
  let client: Redis | undefined;
  let closed = false;
  const drop = () => {
    client?.disconnect();
    client = undefined;
  };
  const open = (i: number) => {
    if (client) return client;
    const s = sentinels[i];
    const c = new Redis({
      host: s.host,
      port: s.port ?? 26379,
      family: s.family ?? options.family,
      username: options.sentinelUsername,
      password: options.sentinelPassword,
      tls: options.sentinelTLS,
      retryStrategy: () => null,
      enableReadyCheck: false,
      connectTimeout: options.connectTimeout ?? DEFAULT_SENTINEL_TIMEOUT_MS,
      commandTimeout: options.sentinelCommandTimeout ?? DEFAULT_SENTINEL_TIMEOUT_MS,
    });
    c.on('error', () => {});
    // so that a process whose clients all quit can exit
    c.once('connect', () => c.stream?.unref());
    client = c;
    return c;
  };
  return {
    async resolve() {
      let lastError = 'no sentinel configured';
      for (let k = 0; k < sentinels.length && !closed; k++) {
        const i = (current + k) % sentinels.length;
        const where = `sentinel ${sentinels[i].host}:${sentinels[i].port ?? 26379}`;
        // a connection to another sentinel than the one tried now is not reused
        if (k > 0) drop();
        try {
          const reply = await open(i).call(
            'SENTINEL',
            'get-master-addr-by-name',
            options.name as string,
          );
          if (closed) break;
          if (Array.isArray(reply) && reply.length >= 2) {
            current = i;
            return `${reply[0]}:${reply[1]}`;
          }
          lastError = `${where} does not know master '${options.name}'`;
        } catch (err) {
          lastError = `${where}: ${(err as Error)?.message}`;
        }
        drop();
      }
      if (closed) drop();
      throw new Error(closed ? 'closed' : lastError);
    },
    close() {
      closed = true;
      drop();
    },
  };
}

const DEFAULT_SENTINEL_TIMEOUT_MS = 2000;

/**
 * The endpoints (`ip:port`) a sentinel's master address stands for, `null` if the host
 * cannot be resolved (nothing is then known and the watchdog does nothing).
 */
export async function lookupEndpoints(address: string): Promise<string[] | null> {
  const i = address.lastIndexOf(':');
  const host = address.slice(0, i);
  const port = address.slice(i + 1);
  if (isIP(host)) return [normalizeEndpoint(host, port)!];
  let timer: NodeJS.Timeout | undefined;
  try {
    const found = await Promise.race([
      dnsLookup(host, { all: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('dns timeout')), 2000);
        timer.unref();
      }),
    ]);
    return found.map(a => normalizeEndpoint(a.address, port)!);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * ioredis reports "All sentinels are unreachable. Retrying from scratch" while the
 * sentinels still flag the old master as down right after a failover, i.e. while a client
 * the watchdog just moved resolves the new one. That is not an outage of Redis.
 */
export function isSentinelRetryNotice(err: unknown): boolean {
  return !!(err as Error | undefined)?.message?.includes(
    'All sentinels are unreachable. Retrying from scratch',
  );
}

/** How long after a watchdog-forced reconnect `isSentinelRetryNotice` errors are not reported. */
export const FORCED_RECONNECT_GRACE_MS = 10_000;

/** At most one forced reconnect-and-resend per client in this window. */
export const READONLY_RECONNECT_WINDOW_MS = 10_000;

export function isReadonlyError(err: unknown): boolean {
  return !!(err as Error | undefined)?.message?.includes('READONLY');
}

/**
 * A READONLY reply means the connection points at a master that was demoted
 * (Sentinel/cluster failover). The socket stays open, so ioredis would never reconnect
 * by itself, hence 2 = reconnect and resend the failed command. Against a node that
 * stays a replica (misconfigured host, a Service balancing over master and replicas)
 * that would reconnect about 20 times a second and the command would never settle, so
 * only one forced reconnect is allowed per window: within it the command rejects.
 * @param lastForcedAt when the previous forced reconnect was granted, if any
 */
export function decideReadonlyReconnect(
  err: unknown,
  lastForcedAt: number | undefined,
  now: number,
  windowMs: number = READONLY_RECONNECT_WINDOW_MS,
): 2 | false {
  if (!isReadonlyError(err)) return false;
  if (lastForcedAt !== undefined && now - lastForcedAt < windowMs) return false;
  return 2;
}

/**
 * A `reconnectOnError` for ONE client (the state is per client): applies
 * `decideReadonlyReconnect` and reports the READONLY condition once per outage and its
 * end, i.e. once no READONLY was seen for two windows.
 */
export function createReadonlyReconnect(
  options: {
    log?: (message: string) => void;
    now?: () => number;
    windowMs?: number;
    /** arms the timer that detects the end of the condition; must not keep the process alive */
    schedule?: (fn: () => void, ms: number) => void;
  } = {},
): (err: Error) => 2 | false {
  const {
    log = (m: string) => getLogger().warn(m),
    now = Date.now,
    windowMs = READONLY_RECONNECT_WINDOW_MS,
    schedule = (fn: () => void, ms: number) => setTimeout(fn, ms).unref(),
  } = options;
  let lastForcedAt: number | undefined;
  let lastSeenAt = 0;
  let reported = false;
  const checkRecovered = () => {
    const quietFor = now() - lastSeenAt;
    if (quietFor < 2 * windowMs) return schedule(checkRecovered, 2 * windowMs - quietFor);
    reported = false;
    log('Redis accepts writes again (no READONLY replies lately)');
  };
  return (err: Error) => {
    if (!isReadonlyError(err)) return false;
    const t = now();
    lastSeenAt = t;
    if (!reported) {
      reported = true;
      log(
        'Redis answered READONLY: the connection points at a read-only replica ' +
          '(failover in progress, or a configured host that is not the master). ' +
          `Reconnecting at most once per ${windowMs / 1000}s; other writes fail until it recovers`,
      );
      schedule(checkRecovered, 2 * windowMs);
    }
    const decision = decideReadonlyReconnect(err, lastForcedAt, t, windowMs);
    if (decision === 2) lastForcedAt = t;
    return decision;
  };
}

const outageLogged = new WeakSet<object>();

/** Whether the manager already reports this client's errors (see `silenceClientErrors`). */
export function hasOutageLogger(client: unknown): boolean {
  return typeof client === 'object' && client !== null && outageLogged.has(client);
}

/**
 * ioredis prints every connection error with console.error, i.e. one line per retry for
 * as long as Redis is away. Report an outage once through the SDK logger instead and
 * re-arm when the client is ready again.
 */
export function attachOutageLogger(
  client: Pick<Redis, 'on'> | Pick<Cluster, 'on'>,
  log: (message: string) => void = m => getLogger().warn(m),
  /** errors that are expected right now and say nothing about Redis being away */
  ignore: (err: Error) => boolean = () => false,
) {
  let reported = false;
  const emitter = client as {
    on: (event: string, listener: (...args: any[]) => void) => unknown;
  };
  emitter.on('error', (err: Error) => {
    if (reported || ignore(err)) return;
    reported = true;
    log(
      `Redis connection error (further errors suppressed until it recovers): ${err?.message}`,
    );
  });
  emitter.on('ready', () => {
    reported = false;
  });
  outageLogged.add(client);
}

/** Returns a copy of the connection details with `prefix` as the deployment-wide key prefix. */
export function withRedisKeyPrefix<T extends RedisDetails>(
  details: T,
  prefix?: string,
): T {
  if (!prefix) return details;
  if (isCluster(details)) {
    return { ...details, options: { ...details.options, keyPrefix: prefix } };
  }
  return { ...details, keyPrefix: prefix };
}

/**
 * The deployment-wide key prefix is composed with per-client prefixes
 * (`getClient({ keyPrefix: 'bus_' })` uses `<prefix>bus_`). ioredis does not prefix
 * pub/sub channels, so pub/sub users must apply `prefix` themselves.
 */
export class RedisManager {
  redisConnection: RedisDetails;
  /** Deployment-wide prefix, always ending with ':' when set. */
  readonly prefix: string;

  private readonly tracked = new Set<Redis>();
  private watchdog?: FailoverWatchdog;
  private closed = false;
  private readonly forcedAt = new WeakMap<object, number>();
  private resolver?: ReturnType<typeof createSentinelMasterResolver>;

  /**
   * @param options.failoverCheckIntervalMs overrides REDIS_FAILOVER_CHECK_INTERVAL_MS
   *   (default 3000; 0 disables the Sentinel failover watchdog)
   */
  constructor(
    redisDetails?: RedisDetails,
    options: { failoverCheckIntervalMs?: number } = {},
  ) {
    let keyPrefix: string;
    if (isCluster(redisDetails)) {
      const { keyPrefix: p, redisOptions, ...options } = redisDetails.options ?? {};
      // ioredis Cluster copies redisOptions.keyPrefix into keyPrefix when that is unset,
      // which would prefix the "unprefixed" clients
      const { keyPrefix: nodePrefix, ...nodeOptions } = redisOptions ?? {};
      keyPrefix = p || nodePrefix || '';
      this.redisConnection = {
        ...redisDetails,
        options: { ...options, ...(redisOptions ? { redisOptions: nodeOptions } : {}) },
      };
    } else {
      const { keyPrefix: p = '', ...options } = redisDetails ?? {};
      keyPrefix = p;
      this.redisConnection = {
        ...withRedisConnectionDefaults(options),
        maxRetriesPerRequest: null,
      };
    }
    // a separator keeps prefixes like 'app' and 'app2' from overlapping
    this.prefix = keyPrefix && !keyPrefix.endsWith(':') ? `${keyPrefix}:` : keyPrefix;
    // Redis hashes the whole key when the first {} pair is empty, which no appended tag can fix
    if (isCluster(this.redisConnection) && this.hashTag() === '') {
      throw new Error(`Invalid Redis key prefix '${this.prefix}': empty hash tag`);
    }
    const intervalMs =
      options.failoverCheckIntervalMs ??
      parseFailoverCheckInterval(process.env.REDIS_FAILOVER_CHECK_INTERVAL_MS);
    const conn = this.redisConnection as RedisOptions;
    if (
      !isCluster(this.redisConnection) &&
      intervalMs > 0 &&
      Array.isArray(conn.sentinels) &&
      conn.sentinels.length > 0 &&
      typeof conn.name === 'string' &&
      conn.role !== 'slave'
    ) {
      this.resolver = createSentinelMasterResolver(conn);
      this.watchdog = new FailoverWatchdog({
        resolve: this.resolver.resolve,
        // behind NAT the socket's address is not the one the sentinel announces
        lookup: conn.natMap ? undefined : lookupEndpoints,
        clients: () => this.tracked as unknown as Iterable<WatchedClient>,
        onReconnect: client => this.forcedAt.set(client, Date.now()),
        intervalMs,
        log: {
          warn: m => getLogger().warn(m),
          info: m => getLogger().info(m),
        },
      });
    }
  }

  /**
   * Stops the failover watchdog for good; clients are left to their owners. Not tied to
   * `beginShutdown`: a frozen master during the shutdown drain stalls hooks, so the
   * watchdog keeps working until the manager is closed.
   */
  close() {
    this.closed = true;
    this.watchdog?.stop();
    this.resolver?.close();
    this.tracked.clear();
  }

  /**
   * Tracks `client` and the clients it duplicates (BullMQ, the Socket.IO adapter, hermes
   * and the EventBus all duplicate or create their connections from these) for the
   * failover watchdog. Untracked on `end`.
   */
  private track(client: Redis): Redis {
    // a replica reader is deliberately not on the master
    if (!this.watchdog || this.closed || client.options.role === 'slave') return client;
    this.tracked.add(client);
    client.once('end', () => this.tracked.delete(client));
    const duplicate = client.duplicate.bind(client);
    client.duplicate = override => this.track(duplicate(override));
    this.watchdog.start();
    return client;
  }

  getClient(options?: RedisOptions): Redis | Cluster {
    return this.createClient(options, this.prefix + (options?.keyPrefix ?? ''));
  }

  /** BullMQ rejects clients with a keyPrefix; use with `bullMQOptions`. */
  getUnprefixedClient(options?: RedisOptions): Redis | Cluster {
    return this.createClient(options, '');
  }

  /** Queue/Worker options placing BullMQ keys under the deployment prefix. */
  bullMQOptions(connection: Redis | Cluster) {
    // A cluster needs a hash tag to keep a queue's keys in one slot. Use the
    // deployment's own tag if it has one; else add one after the prefix (ACL match).
    const needsTag = isCluster(this.redisConnection) && this.hashTag() === undefined;
    const prefix = `${this.prefix}${needsTag ? '{bull}' : 'bull'}`;
    return { connection, prefix };
  }

  /** The hash tag Redis would use: undefined if there is none, '' if the first pair is empty. */
  private hashTag(): string | undefined {
    const i = this.prefix.indexOf('{');
    const j = i < 0 ? -1 : this.prefix.indexOf('}', i + 1);
    return j < 0 ? undefined : this.prefix.slice(i + 1, j);
  }

  private createClient(options: RedisOptions | undefined, keyPrefix: string) {
    const { keyPrefix: _, ...rest } = options ?? {};
    if (isCluster(this.redisConnection)) {
      const clusterOptions = this.redisConnection.options;
      const redisOptions: RedisOptions = {
        ...clusterOptions.redisOptions,
        ...rest,
        maxRetriesPerRequest: null,
      };
      // a function given in the config wins
      redisOptions.reconnectOnError ??= createReadonlyReconnect();
      const cluster = new Cluster(this.redisConnection.nodes, {
        ...clusterOptions,
        keyPrefix,
        redisOptions,
      });
      attachOutageLogger(cluster);
      return cluster;
    }
    const standaloneOptions: RedisOptions = {
      ...this.redisConnection,
      ...rest,
      keyPrefix,
    };
    standaloneOptions.reconnectOnError ??= createReadonlyReconnect();
    const client = new Redis(standaloneOptions);
    attachOutageLogger(
      client,
      undefined,
      err =>
        isSentinelRetryNotice(err) &&
        Date.now() - (this.forcedAt.get(client) ?? -Infinity) < FORCED_RECONNECT_GRACE_MS,
    );
    return this.track(client);
  }
}

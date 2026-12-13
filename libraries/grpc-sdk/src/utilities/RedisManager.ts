import { Cluster, ClusterOptions, Redis, RedisOptions } from 'ioredis';
import { getLogger } from './GrpcSdkContext.js';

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
 * - `failoverDetector` (Sentinel only): a master that freezes without closing its
 *   sockets (paused container, SIGSTOP, partition) is otherwise only left once a
 *   command times out; with it ioredis subscribes to `+switch-master` on the sentinels
 *   and drops the old master connection as soon as a failover is announced.
 * - `keepAlive`: lets the kernel notice a dead peer (host loss, partition). It does not
 *   help against a frozen process, whose kernel still acknowledges probes.
 *
 * There is deliberately no `commandTimeout` default: it would also fail blocking
 * commands (BullMQ workers' BZPOPMIN, XREAD BLOCK) and idle subscriber connections.
 */
export function withRedisConnectionDefaults(options: RedisOptions): RedisOptions {
  const isSentinel = Array.isArray(options.sentinels) && options.sentinels.length > 0;
  return {
    ...options,
    keepAlive: options.keepAlive ?? DEFAULT_REDIS_KEEP_ALIVE_MS,
    ...(isSentinel ? { failoverDetector: options.failoverDetector ?? true } : {}),
  };
}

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
) {
  let reported = false;
  const emitter = client as {
    on: (event: string, listener: (...args: any[]) => void) => unknown;
  };
  emitter.on('error', (err: Error) => {
    if (reported) return;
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

  constructor(redisDetails?: RedisDetails) {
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
    attachOutageLogger(client);
    return client;
  }
}

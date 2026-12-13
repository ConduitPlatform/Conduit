import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { Cluster, Redis, RedisOptions } from 'ioredis';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import {
  attachOutageLogger,
  createSentinelMasterResolver,
  isSentinelRetryNotice,
  hasOutageLogger,
  createReadonlyReconnect,
  decideReadonlyReconnect,
  DEFAULT_REDIS_KEEP_ALIVE_MS,
  RedisManager,
  withRedisConnectionDefaults,
  withRedisKeyPrefix,
} from './RedisManager.js';
import { silenceClientErrors } from './redisHelpers.js';

const clients: (Redis | Cluster)[] = [];
function track<T extends Redis | Cluster>(client: T): T {
  clients.push(client);
  client.on('error', () => {});
  return client;
}
after(() => clients.forEach(c => c.disconnect()));
const kp = (c: Redis | Cluster) => c.options.keyPrefix ?? '';

const standalone = (keyPrefix?: string) =>
  new RedisManager({
    host: '127.0.0.1',
    port: 1,
    lazyConnect: true,
    ...(keyPrefix !== undefined ? { keyPrefix } : {}),
  });
const cluster = (keyPrefix?: string) =>
  new RedisManager({
    nodes: [{ host: '127.0.0.1', port: 1 }],
    options: { lazyConnect: true, ...(keyPrefix ? { keyPrefix } : {}) },
  });

describe('RedisManager key prefix', () => {
  it('keeps today’s behaviour when no global prefix is set', () => {
    const m = standalone();
    assert.equal(m.prefix, '');
    assert.equal(kp(track(m.getClient())), '');
    assert.equal(kp(track(m.getClient({ keyPrefix: 'bus_' }))), 'bus_');
    const conn = track(m.getUnprefixedClient());
    assert.equal(m.bullMQOptions(conn).prefix, 'bull');
  });

  it('applies per-client prefixes on a cluster even without a global prefix', () => {
    const m = cluster();
    assert.equal(m.prefix, '');
    assert.equal(kp(track(m.getClient({ keyPrefix: 'database_' }))), 'database_');
  });

  it('composes global and per-client prefixes (standalone)', () => {
    const m = standalone('tenant-a:');
    assert.equal(m.prefix, 'tenant-a:');
    assert.equal(kp(track(m.getClient())), 'tenant-a:');
    assert.equal(kp(track(m.getClient({ keyPrefix: 'bus_' }))), 'tenant-a:bus_');
    assert.equal((m.redisConnection as { keyPrefix?: string }).keyPrefix, undefined);
  });

  it('composes global and per-client prefixes (cluster)', () => {
    const m = cluster('tenant-a:');
    assert.equal(m.prefix, 'tenant-a:');
    const c = track(m.getClient({ keyPrefix: 'auth_metrics_' })) as Cluster;
    assert.equal(kp(c), 'tenant-a:auth_metrics_');
    assert.equal(kp(track(m.getClient())), 'tenant-a:');
  });

  it('gives BullMQ an unprefixed client and the prefix through its own option', () => {
    const m = standalone('tenant-a:');
    const conn = track(m.getUnprefixedClient());
    assert.equal(kp(conn), '');
    assert.deepEqual(m.bullMQOptions(conn), {
      connection: conn,
      prefix: 'tenant-a:bull',
    });
  });

  it('keeps BullMQ keys in one slot on a cluster and under the prefix', () => {
    const bull = (m: RedisManager) => {
      const prefix = m.bullMQOptions(track(m.getUnprefixedClient())).prefix;
      assert.ok(prefix.startsWith(m.prefix));
      return prefix;
    };
    const braced = cluster('{tenant-a}');
    assert.equal(braced.prefix, '{tenant-a}:');
    assert.equal(bull(braced), '{tenant-a}:bull');
    assert.equal(bull(cluster('tenant-a:')), 'tenant-a:{bull}');
    assert.equal(bull(cluster()), '{bull}');
    assert.equal(bull(standalone('{tenant-a}')), '{tenant-a}:bull');
    assert.equal(bull(cluster('a{b}c')), 'a{b}c:bull');
    assert.equal(bull(standalone('{}')), '{}:bull');
    assert.throws(() => cluster('{}'), /empty hash tag/);
    assert.throws(() => cluster('a{}{b}'), /empty hash tag/);
  });

  it('treats redisOptions.keyPrefix on a cluster as the deployment prefix', () => {
    const redisOptions = { keyPrefix: 'tenant-a:' };
    const m = new RedisManager({
      nodes: [{ host: '127.0.0.1', port: 1 }],
      options: { lazyConnect: true, redisOptions },
    });
    assert.equal(m.prefix, 'tenant-a:');
    assert.equal(kp(track(m.getUnprefixedClient())), '');
    assert.equal(kp(track(m.getClient())), 'tenant-a:');
    const both = new RedisManager({
      nodes: [{ host: '127.0.0.1', port: 1 }],
      options: { lazyConnect: true, keyPrefix: 'wins:', redisOptions },
    });
    assert.equal(both.prefix, 'wins:');
  });

  it('appends a separator to a prefix without one', () => {
    assert.equal(standalone('app').prefix, 'app:');
    assert.equal(cluster('app').prefix, 'app:');
    assert.equal(standalone('app:').prefix, 'app:');
  });

  it('passes caller options and maxRetriesPerRequest to cluster nodes', () => {
    const c = track(cluster('tenant-a:').getClient({ connectionName: 'x' })) as Cluster;
    assert.equal(c.options.redisOptions?.connectionName, 'x');
    assert.equal(c.options.redisOptions?.maxRetriesPerRequest, null);
  });

  it('withRedisKeyPrefix sets the prefix RedisManager reads', () => {
    assert.deepEqual(withRedisKeyPrefix({ host: 'h' }, undefined), { host: 'h' });
    assert.deepEqual(withRedisKeyPrefix({ host: 'h' }, ''), { host: 'h' });
    const s = withRedisKeyPrefix(
      { host: 'h', keyPrefix: 'old:', lazyConnect: true },
      'new:',
    );
    assert.equal(new RedisManager(s).prefix, 'new:');
    const c = withRedisKeyPrefix(
      { nodes: [{ host: 'h', port: 1 }], options: {} },
      'new:',
    );
    assert.deepEqual(c, {
      nodes: [{ host: 'h', port: 1 }],
      options: { keyPrefix: 'new:' },
    });
    assert.equal(new RedisManager(c).prefix, 'new:');
  });
});

describe('RedisManager failover handling', () => {
  const readonly = new Error("READONLY You can't write against a read only replica.");

  it('decides: first READONLY reconnects, then not within the window, then again', () => {
    assert.equal(decideReadonlyReconnect(readonly, undefined, 1000, 10_000), 2);
    assert.equal(decideReadonlyReconnect(readonly, 1000, 1001, 10_000), false);
    assert.equal(decideReadonlyReconnect(readonly, 1000, 10_999, 10_000), false);
    assert.equal(decideReadonlyReconnect(readonly, 1000, 11_000, 10_000), 2);
  });

  it('decides: anything but READONLY never reconnects', () => {
    assert.equal(decideReadonlyReconnect(new Error('ECONNRESET'), undefined, 0), false);
    assert.equal(decideReadonlyReconnect(undefined, undefined, 0), false);
  });

  it('keeps the window per client and logs the condition once per outage', () => {
    let t = 0;
    const timers: (() => void)[] = [];
    const lines: string[] = [];
    const make = () =>
      createReadonlyReconnect({
        log: m => lines.push(m),
        now: () => t,
        windowMs: 10_000,
        schedule: fn => timers.push(fn),
      });
    const a = make();
    const b = make();
    assert.equal(a(readonly), 2);
    assert.equal(a(readonly), false);
    assert.equal(b(readonly), 2); // another client has its own window
    t = 5000;
    assert.equal(a(new Error('ECONNRESET')), false);
    assert.equal(a(readonly), false);
    t = 10_000;
    assert.equal(a(readonly), 2);
    assert.equal(lines.filter(l => /READONLY/.test(l)).length, 2); // once for a, once for b
    // recovery: nothing for two windows, reported once
    t = 31_000;
    timers.shift()!();
    assert.equal(
      lines.some(l => /accepts writes again/.test(l)),
      true,
    );
    const before = lines.length;
    t = 32_000;
    assert.equal(a(readonly), 2); // a new outage is reported again
    assert.equal(lines.length, before + 1);
  });

  it('re-arms the recovery check while READONLY keeps arriving', () => {
    let t = 0;
    const timers: ((...a: any[]) => void)[] = [];
    const delays: number[] = [];
    const lines: string[] = [];
    const f = createReadonlyReconnect({
      log: m => lines.push(m),
      now: () => t,
      windowMs: 10,
      schedule: (fn, ms) => (timers.push(fn), delays.push(ms)),
    });
    f(readonly);
    t = 15;
    f(readonly);
    t = 20;
    timers.shift()!(); // 5 quiet only
    assert.equal(lines.length, 1);
    assert.equal(delays[1], 15);
  });

  it('sets a reconnectOnError for standalone/sentinel clients', () => {
    const c = track(standalone().getClient());
    const own = (c.options as RedisOptions).reconnectOnError!;
    assert.equal(typeof own, 'function');
    // not shared between clients
    const other = (track(standalone().getClient()).options as RedisOptions)
      .reconnectOnError!;
    assert.notEqual(own, other);
    const sentinel = new RedisManager({
      sentinels: [{ host: '127.0.0.1', port: 1 }],
      name: 'mymaster',
      lazyConnect: true,
    });
    assert.equal(
      typeof (track(sentinel.getClient()).options as RedisOptions).reconnectOnError,
      'function',
    );
  });

  it('sets reconnectOnError on cluster nodes', () => {
    const c = track(cluster().getClient()) as Cluster;
    assert.equal(typeof c.options.redisOptions?.reconnectOnError, 'function');
  });

  it('keeps a reconnectOnError the config or the caller provided', () => {
    const mine = () => 1 as const;
    const s = new RedisManager({
      host: '127.0.0.1',
      port: 1,
      lazyConnect: true,
      reconnectOnError: mine,
    });
    assert.equal((track(s.getClient()).options as RedisOptions).reconnectOnError, mine);
    const c = new RedisManager({
      nodes: [{ host: '127.0.0.1', port: 1 }],
      options: { lazyConnect: true, redisOptions: { reconnectOnError: mine } },
    });
    assert.equal(
      (track(c.getClient()) as Cluster).options.redisOptions?.reconnectOnError,
      mine,
    );
    const viaCaller = track(standalone().getClient({ reconnectOnError: mine }));
    assert.equal((viaCaller.options as RedisOptions).reconnectOnError, mine);
  });

  it('logs an outage once and again after the client was ready', () => {
    const client = new EventEmitter();
    const lines: string[] = [];
    attachOutageLogger(client as any, m => lines.push(m));
    client.emit('error', new Error('ECONNREFUSED'));
    client.emit('error', new Error('ECONNREFUSED'));
    client.emit('error', new Error('ECONNREFUSED'));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /ECONNREFUSED/);
    client.emit('ready');
    client.emit('error', new Error('ETIMEDOUT'));
    assert.equal(lines.length, 2);
  });

  it('attaches the outage logger to every client it creates', () => {
    assert.equal(hasOutageLogger(track(standalone().getClient())), true);
    assert.equal(hasOutageLogger(track(standalone().getUnprefixedClient())), true);
    assert.equal(hasOutageLogger(track(cluster().getClient())), true);
  });

  it('does not add a second error listener to managed clients', () => {
    const managed = track(standalone().getClient());
    const before = managed.listenerCount('error');
    silenceClientErrors(managed, 'x');
    assert.equal(managed.listenerCount('error'), before);
    const foreign = new EventEmitter();
    silenceClientErrors(foreign, 'x');
    assert.equal(foreign.listenerCount('error'), 1);
  });
});

describe('connection defaults', () => {
  const sentinels = [{ host: '127.0.0.1', port: 1 }];

  it('sets keepAlive but not ioredis failoverDetector for Sentinel configs', () => {
    const o = withRedisConnectionDefaults({ sentinels, name: 'mymaster' });
    assert.equal('failoverDetector' in o, false);
    assert.equal(o.keepAlive, DEFAULT_REDIS_KEEP_ALIVE_MS);
    assert.equal(o.commandTimeout, undefined);
  });

  it('only sets keepAlive for standalone configs', () => {
    const o = withRedisConnectionDefaults({ host: 'h' });
    assert.equal(o.keepAlive, DEFAULT_REDIS_KEEP_ALIVE_MS);
    assert.equal('failoverDetector' in o, false);
    assert.equal(
      'failoverDetector' in withRedisConnectionDefaults({ sentinels: [] }),
      false,
    );
  });

  it('lets explicit values win, including false and 0', () => {
    const o = withRedisConnectionDefaults({
      sentinels,
      failoverDetector: false,
      keepAlive: 0,
    });
    assert.equal(o.failoverDetector, false);
    assert.equal(o.keepAlive, 0);
    assert.equal(
      withRedisConnectionDefaults({ sentinels, keepAlive: 500 }).keepAlive,
      500,
    );
  });

  it('does not mutate its input', () => {
    const input = { sentinels };
    withRedisConnectionDefaults(input);
    assert.deepEqual(input, { sentinels });
  });

  it('RedisManager applies them to every client it creates, duplicates included; an operator failoverDetector is kept', () => {
    const m = new RedisManager({ sentinels, name: 'mymaster', lazyConnect: true });
    const c = track(m.getClient({ keyPrefix: 'bus_' })) as Redis;
    assert.equal(c.options.failoverDetector, false);
    assert.equal(c.options.keepAlive, DEFAULT_REDIS_KEEP_ALIVE_MS);
    assert.equal(c.options.maxRetriesPerRequest, null);
    const d = track(c.duplicate());
    assert.equal(d.options.keepAlive, DEFAULT_REDIS_KEEP_ALIVE_MS);
    const on = new RedisManager({
      sentinels,
      name: 'm',
      lazyConnect: true,
      failoverDetector: true,
    });
    assert.equal((track(on.getClient()) as Redis).options.failoverDetector, true);
  });

  it('leaves cluster options untouched', () => {
    const m = new RedisManager({
      nodes: [{ host: '127.0.0.1', port: 1 }],
      options: { lazyConnect: true },
    });
    const c = track(m.getClient()) as Cluster;
    assert.equal(c.options.redisOptions?.failoverDetector, undefined);
    assert.equal(c.options.redisOptions?.keepAlive, undefined);
  });
});

describe('RedisManager failover watchdog wiring', () => {
  const sentinels = [{ host: '127.0.0.1', port: 1 }];
  const watchdogOf = (m: RedisManager) =>
    (m as unknown as { watchdog?: { started: boolean; stop: () => void } }).watchdog;
  const trackedOf = (m: RedisManager) =>
    (m as unknown as { tracked: Set<Redis> }).tracked;

  it('exists only for Sentinel configs with a name and an interval', () => {
    const lazy = { lazyConnect: true };
    assert.ok(
      watchdogOf(
        new RedisManager(
          { sentinels, name: 'm', ...lazy },
          { failoverCheckIntervalMs: 50 },
        ),
      ),
    );
    const none = [
      new RedisManager({ host: 'h', ...lazy }, { failoverCheckIntervalMs: 50 }),
      new RedisManager({ sentinels, name: 'm', ...lazy }, { failoverCheckIntervalMs: 0 }),
      new RedisManager(
        { sentinels: [], name: 'm', ...lazy },
        { failoverCheckIntervalMs: 50 },
      ),
      new RedisManager({ sentinels, ...lazy }, { failoverCheckIntervalMs: 50 }),
      new RedisManager(
        { sentinels, name: 'm', role: 'slave', ...lazy },
        { failoverCheckIntervalMs: 50 },
      ),
      new RedisManager(
        { nodes: [{ host: 'h', port: 1 }], options: lazy },
        { failoverCheckIntervalMs: 50 },
      ),
    ];
    for (const m of none) assert.equal(watchdogOf(m), undefined);
  });

  it('tracks clients and their duplicates (nested too) until they end, and stops on shutdown', async () => {
    const m = new RedisManager(
      { sentinels, name: 'm', lazyConnect: true },
      { failoverCheckIntervalMs: 60_000 },
    );
    const c = track(m.getClient()) as Redis;
    const d = track(c.duplicate());
    const dd = track(d.duplicate());
    assert.deepEqual([...trackedOf(m)], [c, d, dd]);
    assert.equal(watchdogOf(m)!.started, true);
    d.disconnect();
    await new Promise(r => setImmediate(r));
    assert.equal(trackedOf(m).has(d), false);
    m.close();
    assert.equal(watchdogOf(m)!.started, false);
    const late = track(m.getClient());
    assert.equal(trackedOf(m).has(late as Redis), false);
    assert.equal(watchdogOf(m)!.started, false);
  });
});

describe('sentinel master resolver', () => {
  /** answers every command with `reply` (a raw RESP string) */
  function fakeSentinel(reply: () => string | undefined) {
    const socks = new Set<net.Socket>();
    const server = net.createServer(sock => {
      socks.add(sock);
      sock.on('error', () => {});
      sock.on('data', chunk => {
        // ioredis pipelines CLIENT SETINFO before the command: one reply per command
        for (const cmd of chunk.toString().split(/(?=\*\d+\r\n\$)/)) {
          const r = cmd.includes('get-master-addr-by-name') ? reply() : '+OK\r\n';
          if (r !== undefined) sock.write(r);
        }
      });
    });
    return new Promise<{ port: number; close: () => void }>(resolve =>
      server.listen(0, '127.0.0.1', () =>
        resolve({
          port: (server.address() as net.AddressInfo).port,
          close: () => {
            socks.forEach(x => x.destroy());
            server.close();
          },
        }),
      ),
    );
  }
  const addr = (h: string, p: string) =>
    `*2\r\n$${h.length}\r\n${h}\r\n$${p.length}\r\n${p}\r\n`;

  it('returns host:port, and says so when the sentinel does not know the master', async () => {
    const good = await fakeSentinel(() => addr('10.0.0.5', '6379'));
    const unknown = await fakeSentinel(() => '*-1\r\n');
    const a = createSentinelMasterResolver({
      sentinels: [{ host: '127.0.0.1', port: good.port }],
      name: 'm',
    });
    assert.equal(await a.resolve(), '10.0.0.5:6379');
    a.close();
    const b = createSentinelMasterResolver({
      sentinels: [{ host: '127.0.0.1', port: unknown.port }],
      name: 'nope',
    });
    await assert.rejects(b.resolve(), /does not know master 'nope'/);
    b.close();
    good.close();
    unknown.close();
  });

  it('falls through to the next sentinel and honours sentinelCommandTimeout', async () => {
    const silent = await fakeSentinel(() => undefined);
    const good = await fakeSentinel(() => addr('10.0.0.5', '6379'));
    const r = createSentinelMasterResolver({
      sentinels: [
        { host: '127.0.0.1', port: silent.port },
        { host: '127.0.0.1', port: good.port },
      ],
      name: 'm',
      sentinelCommandTimeout: 100,
    });
    const t = Date.now();
    assert.equal(await r.resolve(), '10.0.0.5:6379');
    assert.ok(Date.now() - t < 1500);
    r.close();
    silent.close();
    good.close();
  });

  it('opens no further connection when closed during a resolve', async () => {
    let connections = 0;
    const socks = new Set<net.Socket>();
    const server = net.createServer(sock => {
      connections++;
      socks.add(sock);
      sock.on('error', () => {});
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as net.AddressInfo).port;
    const r = createSentinelMasterResolver({
      sentinels: [
        { host: '127.0.0.1', port },
        { host: '127.0.0.1', port },
      ],
      name: 'm',
      sentinelCommandTimeout: 100,
    });
    const p = r.resolve();
    r.close();
    await assert.rejects(p, /closed/);
    await new Promise(res => setTimeout(res, 300));
    assert.ok(connections <= 1);
    socks.forEach(x => x.destroy());
    server.close();
  });
});

describe('outage logger transient notices', () => {
  it('does not report an ignored error and still reports a real one', () => {
    const e = new EventEmitter();
    const logs: string[] = [];
    attachOutageLogger(e as never, m => logs.push(m), isSentinelRetryNotice);
    e.emit(
      'error',
      new Error('All sentinels are unreachable. Retrying from scratch after 10ms'),
    );
    assert.deepEqual(logs, []);
    e.emit('error', new Error('connect ECONNREFUSED'));
    e.emit('error', new Error('again'));
    assert.equal(logs.length, 1);
  });
});

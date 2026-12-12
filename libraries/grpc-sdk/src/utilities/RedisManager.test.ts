import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { Cluster, Redis, RedisOptions } from 'ioredis';
import { EventEmitter } from 'node:events';
import {
  attachOutageLogger,
  hasOutageLogger,
  reconnectOnReadonly,
  RedisManager,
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
  it('reconnects and resends on READONLY only', () => {
    assert.equal(
      reconnectOnReadonly(
        new Error("READONLY You can't write against a read only replica."),
      ),
      2,
    );
    assert.equal(reconnectOnReadonly(new Error('ECONNRESET')), false);
    assert.equal(reconnectOnReadonly(undefined as unknown as Error), false);
  });

  it('sets reconnectOnError for standalone/sentinel clients', () => {
    const c = track(standalone().getClient());
    assert.equal((c.options as RedisOptions).reconnectOnError, reconnectOnReadonly);
    const sentinel = new RedisManager({
      sentinels: [{ host: '127.0.0.1', port: 1 }],
      name: 'mymaster',
      lazyConnect: true,
    });
    assert.equal(
      (track(sentinel.getClient()).options as RedisOptions).reconnectOnError,
      reconnectOnReadonly,
    );
  });

  it('sets reconnectOnError on cluster nodes', () => {
    const c = track(cluster().getClient()) as Cluster;
    assert.equal(c.options.redisOptions?.reconnectOnError, reconnectOnReadonly);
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

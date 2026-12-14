import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createLastKnownConfigs,
  decideReconcileWrite,
  isClusterClient,
  readConfigWithVersion,
  parseVersionKey,
  pickRepairSource,
  planConfigRepair,
  runConfigRepair,
  writeRepair,
  RAISE_VERSION_SCRIPT,
  type RepairStore,
} from '../src/utils/configRepair.ts';
import { readConfigWithFallback } from '../src/utils/configFallback.ts';
import { guardMiddleware } from '../src/utils/guardMiddleware.ts';
import { createFailureLogThrottle } from '../src/utils/failureLogThrottle.ts';

const cfg = (o: object) => JSON.stringify(o);

describe('pickRepairSource', () => {
  it('prefers the database on a tie and the higher version otherwise', () => {
    const db = { config: cfg({ a: 1 }), version: 3 };
    assert.equal(
      pickRepairSource(db, { config: cfg({ a: 2 }), version: 3 })?.source,
      'database',
    );
    assert.equal(
      pickRepairSource(db, { config: cfg({ a: 2 }), version: 4 })?.source,
      'memory',
    );
    assert.equal(
      pickRepairSource(db, { config: cfg({ a: 2 }), version: 2 })?.source,
      'database',
    );
  });
  it('uses whichever exists, and nothing when neither does', () => {
    const v = { config: '{}', version: 1 };
    assert.equal(pickRepairSource(v, undefined)?.source, 'database');
    assert.equal(pickRepairSource(undefined, v)?.source, 'memory');
    assert.equal(pickRepairSource(undefined, undefined), undefined);
  });
});

describe('planConfigRepair', () => {
  const mirror = { config: cfg({ env: 'production' }), version: 2 };

  it('rewrites config and version when Redis lost both', () => {
    const [a, ...rest] = planConfigRepair([
      { name: 'core', redis: { config: null, version: null }, mirror },
    ]);
    assert.equal(rest.length, 0);
    assert.deepEqual(a, {
      name: 'core',
      source: 'database',
      config: mirror.config,
      version: 2,
      writeConfig: true,
      writeVersion: true,
    });
  });

  it('ignores a memory copy that never came with a version when the mirror exists', () => {
    const [a] = planConfigRepair([
      {
        name: 'x',
        redis: { config: null, version: null },
        mirror,
        memory: { config: cfg({ other: 1 }), version: null },
      },
    ]);
    assert.equal(a.source, 'database');
    assert.equal(a.version, 2);
  });

  it('restores an unversioned memory copy without a version key when nothing else exists', () => {
    const [a] = planConfigRepair([
      {
        name: 'x',
        redis: { config: null, version: null },
        memory: { config: cfg({ a: 1 }), version: null },
      },
    ]);
    assert.equal(a.source, 'memory');
    assert.equal(a.writeConfig, true);
    assert.equal(a.writeVersion, false);
    assert.equal(a.version, null);
  });

  it('falls back to the in-memory copy when the database mirror is unavailable', () => {
    const memory = { config: cfg({ env: 'production' }), version: 5 };
    const [a] = planConfigRepair([
      { name: 'admin', redis: { config: undefined, version: null }, memory },
    ]);
    assert.equal(a.source, 'memory');
    assert.equal(a.version, 5);
  });

  it('never replaces a config that is present, whatever the versions', () => {
    assert.deepEqual(
      planConfigRepair([
        {
          name: 'core',
          redis: { config: cfg({ env: 'development' }), version: 1 },
          mirror: { config: cfg({ env: 'production' }), version: 9 },
          memory: { config: cfg({ env: 'production' }), version: 9 },
        },
      ]),
      [],
    );
  });

  it('restores a lone missing version key only next to an equal config', () => {
    const equal = planConfigRepair([
      {
        name: 'x',
        redis: { config: JSON.stringify({ b: 1, a: 2 }), version: null },
        mirror: { config: JSON.stringify({ a: 2, b: 1 }), version: 4 },
      },
    ]);
    assert.equal(equal.length, 1);
    assert.equal(equal[0].writeConfig, false);
    assert.equal(equal[0].writeVersion, true);
    const different = planConfigRepair([
      {
        name: 'x',
        redis: { config: cfg({ a: 3 }), version: null },
        mirror: { config: cfg({ a: 2 }), version: 4 },
      },
    ]);
    assert.deepEqual(different, []);
    assert.deepEqual(
      planConfigRepair([
        {
          name: 'x',
          redis: { config: 'not json', version: null },
          mirror: { config: cfg({}), version: 1 },
        },
      ]),
      [],
    );
  });

  it('keeps a version key that is already at least the source version', () => {
    const [a] = planConfigRepair([
      { name: 'x', redis: { config: null, version: 7 }, mirror },
    ]);
    assert.equal(a.writeConfig, true);
    assert.equal(a.writeVersion, false);
    const [b] = planConfigRepair([
      { name: 'x', redis: { config: null, version: 1 }, mirror },
    ]);
    assert.equal(b.writeVersion, true);
  });

  it('plans nothing without a source, and per key independently', () => {
    const out = planConfigRepair([
      { name: 'none', redis: { config: null, version: null } },
      { name: 'ok', redis: { config: '{}', version: 1 }, mirror },
      { name: 'lost', redis: { config: null, version: null }, mirror },
    ]);
    assert.deepEqual(
      out.map(a => a.name),
      ['lost'],
    );
  });
});

describe('last known configs and version keys', () => {
  it('keeps the version only for the content it came with', () => {
    const known = createLastKnownConfigs();
    known.remember('a', '{"x":1}', 4);
    known.remember('a', '{"x":1}');
    assert.deepEqual(known.recall('a'), { config: '{"x":1}', version: 4 });
    // other content read without its version is not labelled with the old one
    known.remember('a', '{"x":2}');
    assert.deepEqual(known.recall('a'), { config: '{"x":2}', version: null });
    known.remember('a', '{"x":2}', 6);
    assert.deepEqual(known.recall('a'), { config: '{"x":2}', version: 6 });
    known.forget('a');
    assert.equal(known.recall('a'), undefined);
  });
  it('parses version keys', () => {
    assert.equal(parseVersionKey(null), null);
    assert.equal(parseVersionKey(''), null);
    assert.equal(parseVersionKey('abc'), null);
    assert.equal(parseVersionKey('12'), 12);
  });
});

describe('readConfigWithFallback', () => {
  function setup(read: () => Promise<any>, stored?: any) {
    let now = 0;
    const warnings: string[] = [];
    const infos: string[] = [];
    const remembered: any[] = [];
    let unreadable = 0;
    const throttle = createFailureLogThrottle(1000);
    const call = () =>
      readConfigWithFallback<any>({
        name: 'core',
        read,
        recall: () => stored,
        remember: v => remembered.push(v),
        throttle,
        now: () => now,
        warn: m => warnings.push(m),
        info: m => infos.push(m),
        onUnreadable: () => {
          unreadable++;
        },
      });
    return {
      call,
      warnings,
      infos,
      remembered,
      tick: (ms: number) => (now += ms),
      unreadable: () => unreadable,
    };
  }

  it('returns and remembers a readable config', async () => {
    const s = setup(async () => ({ env: 'production' }));
    assert.deepEqual(await s.call(), { env: 'production' });
    assert.equal(s.remembered.length, 1);
    assert.equal(s.warnings.length, 0);
  });

  it('falls back to the last known config when the key is missing, warning once per interval', async () => {
    const s = setup(async () => null, { env: 'development' });
    assert.deepEqual(await s.call(), { env: 'development' });
    assert.deepEqual(await s.call(), { env: 'development' });
    assert.equal(s.warnings.length, 1);
    assert.match(s.warnings[0], /last known value/);
    s.tick(1000);
    await s.call();
    assert.equal(s.warnings.length, 2);
    assert.equal(s.unreadable(), 3);
  });

  it('returns null (defaults) when nothing is known, and survives a throwing read', async () => {
    const s = setup(async () => {
      throw new Error('Connection is closed.');
    });
    assert.equal(await s.call(), null);
    assert.match(s.warnings[0], /Connection is closed\..*defaults/);
  });

  it('announces recovery once', async () => {
    let value: any = null;
    const s = setup(async () => value);
    await s.call();
    value = { env: 'production' };
    await s.call();
    await s.call();
    assert.equal(s.infos.length, 1);
  });

  it('does not fail when the repair request throws', async () => {
    const r = await readConfigWithFallback<any>({
      name: 'x',
      read: async () => null,
      recall: () => ({ a: 1 }),
      remember: () => {},
      throttle: createFailureLogThrottle(),
      now: () => 0,
      warn: () => {},
      onUnreadable: () => {
        throw new Error('boom');
      },
    });
    assert.deepEqual(r, { a: 1 });
  });
});

describe('guardMiddleware', () => {
  function setup(mw: (req: any, res: any, next: any) => unknown) {
    let now = 0;
    const logs: string[] = [];
    const nexts: unknown[] = [];
    const guarded = guardMiddleware('auth', mw, {
      throttle: createFailureLogThrottle(1000),
      now: () => now,
      log: m => logs.push(m),
    });
    return {
      run: async () => {
        guarded({}, {}, (e?: unknown) => nexts.push(e));
        await new Promise(r => setImmediate(r));
      },
      logs,
      nexts,
      tick: (ms: number) => (now += ms),
    };
  }

  it('logs an async failure once per interval and hands it to express', async () => {
    const s = setup(async () => {
      throw new TypeError("Cannot read properties of null (reading 'env')");
    });
    await s.run();
    await s.run();
    assert.equal(s.logs.length, 1);
    assert.match(s.logs[0], /auth middleware.*reading 'env'/s);
    assert.equal(s.nexts.length, 2);
    assert.ok(s.nexts[0] instanceof TypeError);
    s.tick(1000);
    await s.run();
    assert.equal(s.logs.length, 2);
  });

  it('handles synchronous throws and passes successes through untouched', async () => {
    const bad = setup(() => {
      throw new Error('sync');
    });
    await bad.run();
    assert.equal(bad.logs.length, 1);
    const ok = setup((_req, _res, next) => next());
    await ok.run();
    assert.deepEqual(ok.nexts, [undefined]);
    assert.equal(ok.logs.length, 0);
  });
});

class FakeRedis implements RepairStore {
  data = new Map<string, string>();
  versions = new Map<string, number>();
  /** runs after the config write and before the version write: a concurrent setConfig */
  beforeVersionWrite?: () => void;
  async setConfigIfAbsent(name: string, config: string) {
    if (this.data.has(name)) return false;
    this.data.set(name, config);
    return true;
  }
  async raiseVersion(name: string, version: number) {
    this.beforeVersionWrite?.();
    const current = this.versions.get(name);
    if (current === undefined || current < version) this.versions.set(name, version);
  }
}

describe('writeRepair', () => {
  const action = {
    name: 'chat',
    config: cfg({ a: 1 }),
    version: 3,
    writeConfig: true,
    writeVersion: true,
  };

  it('writes config with NX and then the version', async () => {
    const redis = new FakeRedis();
    assert.equal(await writeRepair(redis, action), true);
    assert.equal(redis.data.get('chat'), action.config);
    assert.equal(redis.versions.get('chat'), 3);
  });

  it('writes nothing when another core got the config in first', async () => {
    const redis = new FakeRedis();
    redis.data.set('chat', cfg({ newer: true }));
    assert.equal(await writeRepair(redis, action), false);
    assert.equal(redis.data.get('chat'), cfg({ newer: true }));
    assert.equal(redis.versions.has('chat'), false);
  });

  it('does not lower a version raised concurrently', async () => {
    const redis = new FakeRedis();
    redis.beforeVersionWrite = () => redis.versions.set('chat', 9);
    await writeRepair(redis, action);
    assert.equal(redis.versions.get('chat'), 9);
  });

  it('writes no version for an unversioned source', async () => {
    const redis = new FakeRedis();
    await writeRepair(redis, { ...action, version: null });
    assert.equal(redis.data.has('chat'), true);
    assert.equal(redis.versions.has('chat'), false);
  });
});

describe('runConfigRepair', () => {
  type Redis = { config: string | null; version: unknown };
  function setup(opts: {
    redis: Record<string, Redis>;
    mirror?: Record<string, { config: string; version: number }>;
    lastKnown?: ReturnType<typeof createLastKnownConfigs>;
  }) {
    const store = new FakeRedis();
    const published: [string, string][] = [];
    const lastKnown = opts.lastKnown ?? createLastKnownConfigs();
    const run = () =>
      runConfigRepair({
        names: Object.keys(opts.redis),
        readRedis: async name => opts.redis[name],
        lastKnown,
        readMirror: async names =>
          new Map(
            Object.entries(opts.mirror ?? {}).filter(([name]) => names.includes(name)),
          ),
        store,
        onRestoredDiffers: (name, config) => published.push([name, config]),
      });
    return { store, published, lastKnown, run };
  }

  it('restores from the database and publishes when this core held something else', async () => {
    const lastKnown = createLastKnownConfigs();
    lastKnown.remember('chat', cfg({ v: 'old' }), 1);
    const s = setup({
      redis: { chat: { config: null, version: null } },
      mirror: { chat: { config: cfg({ v: 'new' }), version: 4 } },
      lastKnown,
    });
    assert.deepEqual(await s.run(), ['chat (database)']);
    assert.equal(s.store.data.get('chat'), cfg({ v: 'new' }));
    assert.equal(s.store.versions.get('chat'), 4);
    assert.deepEqual(s.published, [['chat', cfg({ v: 'new' })]]);
    assert.deepEqual(lastKnown.recall('chat'), { config: cfg({ v: 'new' }), version: 4 });
  });

  it('does not publish when the restored value equals this core copy', async () => {
    const lastKnown = createLastKnownConfigs();
    lastKnown.remember('chat', JSON.stringify({ b: 1, a: 2 }), 4);
    const s = setup({
      redis: { chat: { config: null, version: null } },
      mirror: { chat: { config: JSON.stringify({ a: 2, b: 1 }), version: 4 } },
      lastKnown,
    });
    assert.deepEqual(await s.run(), ['chat (database)']);
    assert.deepEqual(s.published, []);
  });

  it('does not publish when it lost the NX race or only restored a version key', async () => {
    const s = setup({
      redis: {
        chat: { config: null, version: null },
        sms: { config: cfg({ a: 1 }), version: null },
      },
      mirror: {
        chat: { config: cfg({ a: 1 }), version: 2 },
        sms: { config: cfg({ a: 1 }), version: 2 },
      },
    });
    s.store.data.set('chat', cfg({ other: 1 }));
    assert.deepEqual(await s.run(), ['sms (database)']);
    assert.deepEqual(s.published, []);
    assert.equal(s.store.versions.get('sms'), 2);
  });

  it('stale memory does not beat the database mirror', async () => {
    // this core read v5/A from Redis, then another core stored B (v6, mirrored) and this
    // core read B without its version; Redis then lost its keys
    const lastKnown = createLastKnownConfigs();
    lastKnown.remember('chat', cfg({ v: 'A' }), 5);
    lastKnown.remember('chat', cfg({ v: 'B' }));
    const s = setup({
      redis: { chat: { config: null, version: null } },
      mirror: { chat: { config: cfg({ v: 'B' }), version: 6 } },
      lastKnown,
    });
    await s.run();
    assert.equal(s.store.data.get('chat'), cfg({ v: 'B' }));
    assert.equal(s.store.versions.get('chat'), 6);
  });

  it('memory wins over the mirror only with a strictly higher observed version', async () => {
    const lastKnown = createLastKnownConfigs();
    lastKnown.remember('chat', cfg({ v: 'mine' }), 7);
    const s = setup({
      redis: { chat: { config: null, version: null } },
      mirror: { chat: { config: cfg({ v: 'db' }), version: 6 } },
      lastKnown,
    });
    assert.deepEqual(await s.run(), ['chat (memory)']);
    assert.equal(s.store.data.get('chat'), cfg({ v: 'mine' }));
    assert.equal(s.store.versions.get('chat'), 7);
    // equal version: the database wins
    const tie = setup({
      redis: { chat: { config: null, version: null } },
      mirror: { chat: { config: cfg({ v: 'db' }), version: 7 } },
      lastKnown: (() => {
        const k = createLastKnownConfigs();
        k.remember('chat', cfg({ v: 'mine' }), 7);
        return k;
      })(),
    });
    assert.deepEqual(await tie.run(), ['chat (database)']);
  });

  it('records what a healthy Redis returns, with its version', async () => {
    const s = setup({
      redis: { chat: { config: cfg({ a: 1 }), version: '3' } },
    });
    await s.run();
    assert.deepEqual(s.lastKnown.recall('chat'), { config: cfg({ a: 1 }), version: 3 });
  });
});

describe('RAISE_VERSION_SCRIPT', () => {
  it('is a single-key compare-and-set', () => {
    assert.match(RAISE_VERSION_SCRIPT, /KEYS\[1\]/);
    assert.match(RAISE_VERSION_SCRIPT, /ARGV\[1\]/);
  });
});

describe('readConfigWithVersion', () => {
  it('reads content and version with one MGET when there is a dedicated client', async () => {
    const calls: string[][] = [];
    const result = await readConfigWithVersion(
      {
        mget: async (...keys) => {
          calls.push(keys);
          return ['{"a":1}', '4'];
        },
        getKey: async () => assert.fail('no separate reads'),
      },
      'moduleConfigs.chat',
      'moduleConfigs.chat:version',
    );
    assert.deepEqual(calls, [['moduleConfigs.chat', 'moduleConfigs.chat:version']]);
    assert.deepEqual(result, { config: '{"a":1}', version: '4' });
  });

  it('reports missing keys as null, and falls back to two reads without a client', async () => {
    assert.deepEqual(
      await readConfigWithVersion(
        { mget: async () => [null, null], getKey: async () => null },
        'c',
        'v',
      ),
      { config: null, version: null },
    );
    const store: Record<string, string> = { c: 'x', v: '2' };
    assert.deepEqual(
      await readConfigWithVersion({ getKey: async key => store[key] ?? null }, 'c', 'v'),
      { config: 'x', version: '2' },
    );
  });
});

describe('isClusterClient', () => {
  it('recognises the ioredis Cluster marker only', () => {
    assert.equal(isClusterClient({ isCluster: true }), true);
    assert.equal(isClusterClient({ isCluster: false }), false);
    assert.equal(isClusterClient({}), false);
    assert.equal(isClusterClient(undefined), false);
  });
});

describe('decideReconcileWrite', () => {
  it('writes normal changes whatever the document holds', () => {
    assert.equal(
      decideReconcileWrite({ provisional: false, version: 1, dbVersion: 5 }),
      'write',
    );
  });
  it('adopts a document that is as new or newer than a provisional write', () => {
    assert.equal(
      decideReconcileWrite({ provisional: true, version: 1, dbVersion: 5 }),
      'adopt-database',
    );
    assert.equal(
      decideReconcileWrite({ provisional: true, version: 5, dbVersion: 5 }),
      'adopt-database',
    );
  });
  it('writes a provisional config that is newer, or when there is no document', () => {
    assert.equal(
      decideReconcileWrite({ provisional: true, version: 6, dbVersion: 5 }),
      'write',
    );
    assert.equal(
      decideReconcileWrite({ provisional: true, version: 1, dbVersion: undefined }),
      'write',
    );
  });
});

describe('runConfigRepair onRestored', () => {
  it('reports the source of each restored config', async () => {
    const restored: string[] = [];
    const store: RepairStore = {
      setConfigIfAbsent: async () => true,
      raiseVersion: async () => {},
    };
    const lastKnown = createLastKnownConfigs();
    lastKnown.remember('chat', cfg({ a: 1 }), 3);
    await runConfigRepair({
      names: ['chat'],
      readRedis: async () => ({ config: null, version: null }),
      lastKnown,
      readMirror: async () => new Map(),
      store,
      onRestored: (name, source) => restored.push(`${name}:${source}`),
      onRestoredDiffers: () => {},
    });
    assert.deepEqual(restored, ['chat:memory']);
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createLastKnownConfigs,
  parseVersionKey,
  pickRepairSource,
  planConfigRepair,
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
  it('keeps the version when a read does not know it', () => {
    const known = createLastKnownConfigs();
    known.remember('a', '{"x":1}', 4);
    known.remember('a', '{"x":2}');
    assert.deepEqual(known.recall('a'), { config: '{"x":2}', version: 4 });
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

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ClientView,
  createMasterWatch,
  DEFAULT_FAILOVER_CHECK_INTERVAL_MS,
  decideReconnects,
  FailoverWatchdog,
  normalizeEndpoint,
  parseFailoverCheckInterval,
  WatchedClient,
} from './failoverWatchdog.js';

describe('parseFailoverCheckInterval', () => {
  it('defaults, disables on 0 and ignores garbage', () => {
    assert.equal(
      parseFailoverCheckInterval(undefined),
      DEFAULT_FAILOVER_CHECK_INTERVAL_MS,
    );
    assert.equal(parseFailoverCheckInterval(''), DEFAULT_FAILOVER_CHECK_INTERVAL_MS);
    assert.equal(parseFailoverCheckInterval('abc'), DEFAULT_FAILOVER_CHECK_INTERVAL_MS);
    assert.equal(parseFailoverCheckInterval('-5'), DEFAULT_FAILOVER_CHECK_INTERVAL_MS);
    assert.equal(parseFailoverCheckInterval('0'), 0);
    assert.equal(parseFailoverCheckInterval('1500'), 1500);
  });
});

describe('normalizeEndpoint', () => {
  it('writes IPv4-mapped IPv6 as IPv4 and brackets IPv6', () => {
    assert.equal(normalizeEndpoint('::ffff:10.0.0.1', 6379), '10.0.0.1:6379');
    assert.equal(normalizeEndpoint('10.0.0.1', '6379'), '10.0.0.1:6379');
    assert.equal(normalizeEndpoint('::1', 6379), '[::1]:6379');
    assert.equal(normalizeEndpoint(undefined, 6379), undefined);
    assert.equal(normalizeEndpoint('10.0.0.1', undefined), undefined);
  });
});

describe('createMasterWatch', () => {
  it('does not reconnect on the first answer or an unchanged one', () => {
    const w = createMasterWatch();
    assert.equal(w.observe('a:1').reconnect, false);
    assert.equal(w.observe('a:1').reconnect, false);
  });

  it('reports a change once', () => {
    const w = createMasterWatch();
    w.observe('a:1');
    const o = w.observe('b:1');
    assert.deepEqual([o.reconnect, o.from, o.to], [true, 'a:1', 'b:1']);
    assert.equal(w.observe('b:1').reconnect, false);
  });

  it('reports an outage once, keeps the last answer and reports the recovery', () => {
    const w = createMasterWatch();
    w.observe('a:1');
    assert.equal(w.observe(null).outageStarted, true);
    assert.equal(w.observe(null).outageStarted, false);
    const same = w.observe('a:1');
    assert.deepEqual([same.outageEnded, same.reconnect], [true, false]);
    w.observe(null);
    const moved = w.observe('b:1');
    assert.deepEqual(
      [moved.outageEnded, moved.reconnect, moved.from],
      [true, true, 'a:1'],
    );
  });

  it('an outage before the first answer reconnects nothing afterwards', () => {
    const w = createMasterWatch();
    assert.equal(w.observe(null).outageStarted, true);
    const o = w.observe('a:1');
    assert.deepEqual([o.outageEnded, o.reconnect], [true, false]);
  });
});

describe('decideReconnects', () => {
  const master = new Set(['10.0.0.2:6379']);
  const view = (over: Partial<ClientView>): ClientView => ({
    status: 'ready',
    endpoint: '10.0.0.1:6379',
    hasStream: true,
    dialing: false,
    msInState: 0,
    ...over,
  });
  const decide = (
    clients: ClientView[],
    over: Partial<Parameters<typeof decideReconnects>[0]> = {},
  ) =>
    decideReconnects({
      masterEndpoints: master,
      comparable: true,
      answerChanged: false,
      intervalMs: 3000,
      clients,
      ...over,
    });

  it('does nothing while the master is unchanged and clients are on it', () => {
    assert.deepEqual(decide([view({ endpoint: '10.0.0.2:6379' })]), ['none']);
    assert.deepEqual(decide([view({})]), ['none']); // a stale ready client: ioredis' business
  });

  it('on a change moves only the clients that are not on the new master', () => {
    const r = decide(
      [
        view({}),
        view({ endpoint: '10.0.0.2:6379' }),
        view({ status: 'connect', endpoint: '10.0.0.1:6379' }),
        view({ endpoint: undefined }),
        view({ endpoint: undefined, hasStream: false }),
      ],
      { answerChanged: true },
    );
    assert.deepEqual(r, ['destroy', 'none', 'destroy', 'destroy', 'disconnect']);
  });

  it('moves a client stuck in connect on the old master after an interval, not before', () => {
    const stuck = view({ status: 'connect', msInState: 3000 });
    assert.deepEqual(decide([view({ status: 'connect', msInState: 2999 }), stuck]), [
      'none',
      'destroy',
    ]);
  });

  it('leaves a client stuck in connect on the current master alone', () => {
    assert.deepEqual(
      decide([view({ status: 'connect', endpoint: '10.0.0.2:6379', msInState: 60000 })]),
      ['none'],
    );
  });

  it('moves a client that is still dialing after an interval, or on a change', () => {
    const dialing = (ms: number) =>
      view({ status: 'connecting', dialing: true, endpoint: undefined, msInState: ms });
    assert.deepEqual(decide([dialing(10), dialing(3000)]), ['none', 'destroy']);
    assert.deepEqual(decide([dialing(10)], { answerChanged: true }), ['destroy']);
  });

  it('never touches clients that are waiting, reconnecting, resolving or closed', () => {
    const r = decide(
      ['wait', 'reconnecting', 'close', 'end', 'connecting'].map(status =>
        view({ status, msInState: 99999 }),
      ),
      { answerChanged: true },
    );
    assert.deepEqual(r, ['none', 'none', 'none', 'none', 'none']);
  });

  it('does nothing when the master address could not be resolved', () => {
    assert.deepEqual(decide([view({})], { masterEndpoints: null, answerChanged: true }), [
      'none',
    ]);
  });

  it('without comparable addresses (NAT) falls back to reconnecting all on a change', () => {
    const clients = [view({}), view({ endpoint: '10.0.0.2:6379' })];
    assert.deepEqual(decide(clients, { comparable: false, masterEndpoints: null }), [
      'none',
      'none',
    ]);
    assert.deepEqual(
      decide(clients, { comparable: false, masterEndpoints: null, answerChanged: true }),
      ['destroy', 'destroy'],
    );
  });
});

type Fake = WatchedClient & { destroyed: number; calls: (boolean | undefined)[] };

function harness(
  answers: (string | Error)[],
  lookups: Record<string, string[] | null> = {},
  comparable = true,
) {
  const logs: string[] = [];
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const clients: Fake[] = [];
  let clock = 0;
  const mk = (status: string, endpoint?: string, epoch = 1) => {
    const [address, port] = endpoint ? endpoint.split(':') : [undefined, undefined];
    const c: Fake = {
      status,
      connectionEpoch: epoch,
      destroyed: 0,
      calls: [],
      disconnect(r) {
        c.calls.push(r);
      },
      stream: {
        connecting: false,
        remoteAddress: address,
        remotePort: port ? Number(port) : undefined,
        destroy() {
          c.destroyed++;
        },
      },
    };
    clients.push(c);
    return c;
  };
  let i = 0;
  const forced: unknown[] = [];
  const wd = new FailoverWatchdog({
    resolve: async () => {
      const a = answers[Math.min(i++, answers.length - 1)];
      if (a instanceof Error) throw a;
      return a;
    },
    lookup: comparable ? async a => (a in lookups ? lookups[a] : [a]) : undefined,
    clients: () => clients,
    onReconnect: c => forced.push(c),
    intervalMs: 3000,
    now: () => clock,
    log: { warn: m => logs.push('warn ' + m), info: m => logs.push('info ' + m) },
    schedule: (fn, ms) => {
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return t;
    },
    cancel: h => {
      (h as { cancelled: boolean }).cancelled = true;
    },
  });
  return {
    wd,
    logs,
    timers,
    clients,
    mk,
    forced,
    advance: (ms: number) => (clock += ms),
  };
}

describe('FailoverWatchdog', () => {
  it('stays silent and touches no client while the master is unchanged', async () => {
    const h = harness(['a:1']);
    const c = h.mk('ready', 'a:1');
    h.wd.start();
    for (let k = 0; k < 5; k++) await h.wd.tick();
    assert.deepEqual(h.logs, []);
    assert.equal(c.destroyed, 0);
  });

  it('moves only clients that are not on the new master when it changes', async () => {
    const h = harness(['a:1', 'b:1']);
    const old = h.mk('ready', 'a:1');
    const moved = h.mk('ready', 'b:1'); // ioredis got there first (killed master)
    const gone = h.mk('reconnecting');
    h.wd.start();
    await h.wd.tick();
    await h.wd.tick();
    assert.equal(old.destroyed, 1);
    assert.equal(moved.destroyed, 0);
    assert.equal(gone.destroyed, 0);
    assert.deepEqual(h.forced, [old]);
    assert.equal(h.logs.length, 1);
    assert.match(h.logs[0], /master is b:1 \(was a:1\); reconnected 1 client/);
  });

  it('a change of the answer text for the same endpoints reconnects and logs nothing', async () => {
    const h = harness(['127.0.0.1:1', 'localhost:1', '127.0.0.1:1'], {
      'localhost:1': ['127.0.0.1:1', '[::1]:1'],
    });
    const c = h.mk('ready', '127.0.0.1:1');
    h.wd.start();
    for (let k = 0; k < 3; k++) await h.wd.tick();
    assert.equal(c.destroyed, 0);
    assert.deepEqual(h.logs, []);
  });

  it('does nothing while the master host cannot be resolved', async () => {
    const h = harness(['a:1', 'b:1'], { 'b:1': null });
    const c = h.mk('ready', 'a:1');
    h.wd.start();
    await h.wd.tick();
    await h.wd.tick();
    assert.equal(c.destroyed, 0);
  });

  it('moves a client that went back to the old master and stuck in connect, once an interval passed', async () => {
    const h = harness(['a:1', 'b:1']);
    const c = h.mk('ready', 'a:1');
    h.wd.start();
    await h.wd.tick();
    await h.wd.tick(); // change: destroyed, ioredis reconnects through a lagging sentinel
    assert.equal(c.destroyed, 1);
    c.status = 'connect';
    c.connectionEpoch = 2;
    h.advance(100);
    await h.wd.tick(); // first sight of this attempt
    assert.equal(c.destroyed, 1);
    h.advance(3000);
    await h.wd.tick();
    assert.equal(c.destroyed, 2);
    c.connectionEpoch = 3; // a new attempt starts the clock again
    h.advance(100);
    await h.wd.tick();
    assert.equal(c.destroyed, 2);
  });

  it('without comparable addresses it reconnects every open client on a change', async () => {
    const h = harness(['a:1', 'b:1'], {}, false);
    const on = h.mk('ready', 'b:1');
    h.wd.start();
    await h.wd.tick();
    await h.wd.tick();
    assert.equal(on.destroyed, 1);
  });

  it('warns once per outage, keeps clients, informs on recovery', async () => {
    const h = harness(['a:1', new Error('x'), new Error('y'), 'a:1']);
    const c = h.mk('ready', 'a:1');
    h.wd.start();
    for (let k = 0; k < 4; k++) await h.wd.tick();
    assert.equal(h.logs.length, 2);
    assert.match(h.logs[0], /^warn Cannot get the Redis master .*\(x\)/);
    assert.match(h.logs[1], /^info .*answer again/);
    assert.equal(c.destroyed, 0);
  });

  it('survives a throwing client', async () => {
    const h = harness(['a:1', 'b:1']);
    const c = h.mk('ready', 'a:1');
    c.stream!.destroy = () => {
      throw new Error('boom');
    };
    h.mk('ready', 'a:1');
    h.wd.start();
    await h.wd.tick();
    await h.wd.tick();
    assert.match(h.logs[0], /reconnected 1 client/);
  });

  it('re-arms after every check, and stop() cancels and silences it', async () => {
    const h = harness(['a:1', 'b:1']);
    const c = h.mk('ready', 'a:1');
    h.wd.start();
    assert.equal(h.timers.length, 1);
    assert.equal(h.timers[0].ms, 0);
    await h.wd.tick();
    assert.equal(h.timers.at(-1)!.ms, 3000);
    h.wd.stop();
    assert.equal(h.timers.at(-1)!.cancelled, true);
    await h.wd.tick();
    assert.equal(c.destroyed, 0);
    assert.equal(h.wd.started, false);
  });

  it('a check that finishes after stop() acts on nothing', async () => {
    const h = harness(['a:1', 'b:1']);
    const c = h.mk('ready', 'a:1');
    h.wd.start();
    await h.wd.tick();
    const p = h.wd.tick();
    h.wd.stop();
    await p;
    assert.equal(c.destroyed, 0);
    assert.equal(h.timers.filter(t => !t.cancelled).length, 1); // the spent first timer only
  });
});

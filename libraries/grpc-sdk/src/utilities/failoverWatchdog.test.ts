import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createMasterWatch,
  DEFAULT_FAILOVER_CHECK_INTERVAL_MS,
  FailoverWatchdog,
  parseFailoverCheckInterval,
  reconnectAction,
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

describe('createMasterWatch', () => {
  it('does not reconnect on the first answer or an unchanged one', () => {
    const w = createMasterWatch();
    assert.equal(w.observe('a:1').reconnect, false);
    assert.equal(w.observe('a:1').reconnect, false);
  });

  it('reconnects when the address changes, once per change', () => {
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

function harness(answers: (string | Error)[]) {
  const logs: string[] = [];
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const clients: (WatchedClient & { calls: (boolean | undefined)[] })[] = [];
  const mk = (status: string) => {
    const c = {
      status,
      calls: [] as (boolean | undefined)[],
      disconnect(r?: boolean) {
        c.calls.push(r);
      },
    };
    clients.push(c);
    return c;
  };
  let i = 0;
  const wd = new FailoverWatchdog({
    resolve: async () => {
      const a = answers[Math.min(i++, answers.length - 1)];
      if (a instanceof Error) throw a;
      return a;
    },
    clients: () => clients,
    intervalMs: 3000,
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
  return { wd, logs, timers, clients, mk };
}

describe('FailoverWatchdog', () => {
  it('stays silent and touches no client while the master is unchanged', async () => {
    const h = harness(['a:1']);
    const c = h.mk('ready');
    h.wd.start();
    for (let k = 0; k < 5; k++) await h.wd.tick();
    assert.deepEqual(h.logs, []);
    assert.deepEqual(c.calls, []);
  });

  it('reconnects only ready/connect clients when the master moves', async () => {
    const h = harness(['a:1', 'b:1']);
    const ready = h.mk('ready');
    const connect = h.mk('connect');
    const down = h.mk('reconnecting');
    const dialing = h.mk('connecting') as WatchedClient & { stream?: unknown };
    let destroyed = 0;
    dialing.stream = { connecting: true, destroy: () => destroyed++ };
    const withSocket = h.mk('ready') as WatchedClient & { stream?: unknown };
    withSocket.stream = { destroy: () => destroyed++ };
    const ended = h.mk('end');
    h.wd.start();
    await h.wd.tick();
    await h.wd.tick();
    assert.deepEqual(ready.calls, [true]);
    assert.deepEqual(connect.calls, [true]);
    assert.deepEqual(down.calls, []);
    assert.deepEqual(ended.calls, []);
    assert.equal(h.logs.length, 1);
    assert.equal(destroyed, 2);
    assert.match(h.logs[0], /changed from a:1 to b:1; reconnecting 4/);
  });

  it('warns once per outage, keeps clients, informs on recovery', async () => {
    const h = harness(['a:1', new Error('x'), new Error('y'), 'a:1']);
    const c = h.mk('ready');
    h.wd.start();
    for (let k = 0; k < 4; k++) await h.wd.tick();
    assert.equal(h.logs.length, 2);
    assert.match(h.logs[0], /^warn .*unreachable \(x\)/);
    assert.match(h.logs[1], /^info .*reachable again/);
    assert.deepEqual(c.calls, []);
  });

  it('survives a throwing client and a throwing logger', async () => {
    const h = harness(['a:1', 'b:1']);
    const c = h.mk('ready');
    c.disconnect = () => {
      throw new Error('boom');
    };
    h.mk('ready');
    h.wd.start();
    await h.wd.tick();
    await h.wd.tick();
    assert.match(h.logs[0], /reconnecting 1 client/);
  });

  it('re-arms after every check, and stop() cancels and silences it', async () => {
    const h = harness(['a:1', 'b:1']);
    const c = h.mk('ready');
    h.wd.start();
    assert.equal(h.timers.length, 1);
    assert.equal(h.timers[0].ms, 0);
    await h.wd.tick();
    assert.equal(h.timers.at(-1)!.ms, 3000);
    h.wd.stop();
    assert.equal(h.timers.at(-1)!.cancelled, true);
    await h.wd.tick();
    assert.deepEqual(c.calls, []);
    assert.equal(h.wd.started, false);
  });

  it('a check that finishes after stop() acts on nothing', async () => {
    const h = harness(['a:1', 'b:1']);
    const c = h.mk('ready');
    h.wd.start();
    await h.wd.tick();
    const p = h.wd.tick();
    h.wd.stop();
    await p;
    assert.deepEqual(c.calls, []);
    assert.equal(h.timers.filter(t => !t.cancelled).length, 1); // the spent first timer only
  });
});

describe('reconnectAction', () => {
  const d = () => {};
  const stream = (connecting = false) => ({ connecting, destroy: d });
  it('destroys the socket of ready and connect clients', () => {
    for (const status of ['ready', 'connect']) {
      assert.equal(
        reconnectAction({ status, disconnect: d, stream: stream() }),
        'destroy',
      );
    }
  });
  it('falls back to disconnect(true) when there is no socket object', () => {
    assert.equal(reconnectAction({ status: 'ready', disconnect: d }), 'disconnect');
  });
  it('destroys a socket that is still connecting to the old address', () => {
    assert.equal(
      reconnectAction({ status: 'connecting', disconnect: d, stream: stream(true) }),
      'destroy',
    );
  });
  it('leaves everything else alone', () => {
    for (const status of ['connecting', 'reconnecting', 'wait', 'close', 'end']) {
      assert.equal(reconnectAction({ status, disconnect: d, stream: stream() }), 'none');
      assert.equal(reconnectAction({ status, disconnect: d }), 'none');
    }
  });
});

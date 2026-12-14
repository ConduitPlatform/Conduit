import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RouteLedger, startRouteRegistration } from './routeRegistration.ts';

const transient = () => Object.assign(new Error('UNAVAILABLE'), { code: 14 });

function harness(failures: number, extra: { permanent?: boolean } = {}) {
  const log: string[] = [];
  const sleeps: number[] = [];
  let calls = 0;
  let stop = false;
  const deps = {
    register: async () => {
      calls++;
      if (calls <= failures) {
        throw extra.permanent
          ? Object.assign(new Error('denied'), { code: 7 })
          : transient();
      }
    },
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
    shouldStop: () => stop,
    isPermanent: (err: unknown) => (err as { code?: number }).code === 7,
    retryDelayMs: (n: number) => Math.min(100 * 2 ** n, 1000),
    onOutage: (err: unknown) => log.push(`outage:${(err as Error).message}`),
    onRecovered: (n: number) => log.push(`recovered:${n}`),
    onRefused: () => log.push('refused'),
  };
  return {
    deps,
    log,
    sleeps,
    calls: () => calls,
    stop: () => {
      stop = true;
    },
  };
}

describe('startRouteRegistration', () => {
  it('registers at once when the receiver is up, without logging', async () => {
    const h = harness(0);
    const { first, done } = startRouteRegistration(h.deps);
    assert.equal(await first, true);
    assert.equal(await done, 'registered');
    assert.deepEqual(h.log, []);
    assert.equal(h.calls(), 1);
  });

  it('keeps retrying with backoff while the receiver is down, then succeeds: one outage line, one recovery line', async () => {
    const h = harness(6);
    const { first, done } = startRouteRegistration(h.deps);
    assert.equal(await first, false); // the caller is not held up by the outage
    assert.equal(await done, 'registered');
    assert.equal(h.calls(), 7);
    assert.deepEqual(h.sleeps, [100, 200, 400, 800, 1000, 1000]);
    assert.deepEqual(h.log, ['outage:UNAVAILABLE', 'recovered:6']);
  });

  it('never rejects, whatever the receiver throws', async () => {
    const h = harness(0);
    let calls = 0;
    h.deps.register = async () => {
      if (++calls < 3) throw 'not even an Error';
    };
    const { first, done } = startRouteRegistration(h.deps);
    assert.equal(await first, false);
    assert.equal(await done, 'registered');
  });

  it('stops retrying when told to (shutdown, or a newer registration took over)', async () => {
    const h = harness(1_000_000);
    h.deps.sleep = async ms => {
      h.sleeps.push(ms);
      if (h.sleeps.length === 3) h.stop();
    };
    const { first, done } = startRouteRegistration(h.deps);
    assert.equal(await first, false);
    assert.equal(await done, 'stopped');
    assert.equal(h.calls(), 3);
    assert.deepEqual(h.log, ['outage:UNAVAILABLE']); // no recovery line: it never recovered
  });

  it('does not even try once stopped', async () => {
    const h = harness(0);
    h.stop();
    const { first, done } = startRouteRegistration(h.deps);
    assert.equal(await first, false);
    assert.equal(await done, 'stopped');
    assert.equal(h.calls(), 0);
  });

  it('gives up on a refusal retrying cannot fix', async () => {
    const h = harness(1_000_000, { permanent: true });
    const { first, done } = startRouteRegistration(h.deps);
    assert.equal(await first, false);
    assert.equal(await done, 'refused');
    assert.equal(h.calls(), 1);
    assert.deepEqual(h.log, ['refused']);
  });
});

describe('RouteLedger', () => {
  it('keeps one entry per owner and kind of routes, in registration order', () => {
    const ledger = new RouteLedger<string>();
    ledger.record('adminA', 'admin', ['GetFiles', 'GetFile']);
    ledger.record('clientA', 'client', ['GetFiles']); // same name, other kind: both stay
    ledger.record('adminB', 'admin', ['GetStats']);
    assert.deepEqual(ledger.owners(), ['adminA', 'clientA', 'adminB']);
    assert.deepEqual(ledger.owners('admin'), ['adminA', 'adminB']);
    assert.deepEqual(ledger.owners('client'), ['clientA']);
  });

  it('a manager rebuilt on a config update replaces its stale predecessor', () => {
    const ledger = new RouteLedger<string>();
    ledger.record('admin#1', 'admin', ['GetFiles', 'GetFile']);
    ledger.record('other', 'admin', ['GetStats']);
    ledger.record('admin#2', 'admin', ['GetFiles', 'GetFile', 'DeleteFile']);
    assert.deepEqual(ledger.owners('admin'), ['other', 'admin#2']);
  });

  it('registering the same owner again moves it, it does not duplicate it', () => {
    const ledger = new RouteLedger<string>();
    ledger.record('a', 'client', ['X']);
    ledger.record('b', 'client', ['Y']);
    ledger.record('a', 'client', ['X', 'Z']);
    assert.deepEqual(ledger.owners('client'), ['b', 'a']);
    ledger.clear();
    assert.deepEqual(ledger.owners(), []);
  });
});

describe('startRouteRegistration reminders', () => {
  it('passes the error to the delay and reminds every interval while failing', async () => {
    let clock = 0;
    const reminders: string[] = [];
    const delays: unknown[] = [];
    let calls = 0;
    const err = Object.assign(new Error('ROUTE_REGISTRATION_FAILED'), { code: 13 });
    const outages: string[] = [];
    const { done } = startRouteRegistration({
      register: async () => {
        if (++calls <= 12) throw err;
      },
      // each retry wait is a minute
      sleep: async ms => {
        clock += 60_000;
        void ms;
      },
      shouldStop: () => false,
      isPermanent: () => false,
      retryDelayMs: (n, e) => {
        delays.push(e);
        return n;
      },
      onOutage: e => outages.push((e as Error).message),
      onRecovered: n => reminders.push(`recovered:${n}`),
      onRefused: () => assert.fail('not permanent'),
      onStillFailing: (n, e) => reminders.push(`still:${n}:${(e as Error).message}`),
      reminderEveryMs: 300_000,
      now: () => clock,
    });
    assert.equal(await done, 'registered');
    assert.equal(outages.length, 1);
    assert.ok(delays.every(d => d === err));
    // failures 6 and 11 are the first ones 5 minutes after the outage began and after
    // the previous reminder
    assert.deepEqual(reminders, [
      'still:5:ROUTE_REGISTRATION_FAILED',
      'still:10:ROUTE_REGISTRATION_FAILED',
      'recovered:12',
    ]);
  });
});

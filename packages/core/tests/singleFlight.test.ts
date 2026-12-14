import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createSingleFlight } from '../src/utils/singleFlight.ts';

function deferred() {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

describe('createSingleFlight', () => {
  it('runs immediately when idle', async () => {
    let runs = 0;
    const flight = createSingleFlight(async () => {
      runs++;
    });
    await flight();
    await flight();
    assert.equal(runs, 2);
  });

  it('a request during a run causes exactly one more run, started after it', async () => {
    const gates = [deferred(), deferred()];
    const events: string[] = [];
    let n = 0;
    const flight = createSingleFlight(async () => {
      const i = n++;
      events.push(`start${i}`);
      await gates[i].promise;
      events.push(`end${i}`);
    });
    const first = flight();
    await tick();
    const second = flight();
    await tick();
    assert.deepEqual(events, ['start0']);
    gates[0].resolve();
    await first;
    await tick();
    assert.deepEqual(events, ['start0', 'end0', 'start1']);
    gates[1].resolve();
    await second;
    assert.deepEqual(events, ['start0', 'end0', 'start1', 'end1']);
    assert.equal(n, 2);
  });

  it('coalesces many requests into one follow-up run', async () => {
    const gates = [deferred(), deferred()];
    let n = 0;
    const flight = createSingleFlight(async () => {
      await gates[n++].promise;
    });
    const first = flight();
    await tick();
    const rest = [flight(), flight(), flight(), flight()];
    gates[0].resolve();
    await first;
    await tick();
    gates[1].resolve();
    await Promise.all(rest);
    assert.equal(n, 2);
  });

  it('a rejected run does not wedge it, and its follow-up still runs', async () => {
    let n = 0;
    const gate = deferred();
    const flight = createSingleFlight(async () => {
      if (n++ === 0) {
        await gate.promise;
        throw new Error('boom');
      }
    });
    const first = flight();
    await tick();
    const second = flight();
    gate.resolve();
    await assert.rejects(first);
    await second;
    assert.equal(n, 2);
    await flight();
    assert.equal(n, 3);
  });

  it('a rejected follow-up rejects only the callers that asked for it', async () => {
    const gate = deferred();
    let n = 0;
    const flight = createSingleFlight(async () => {
      if (n++ === 0) await gate.promise;
      else throw new Error('second failed');
    });
    const first = flight();
    await tick();
    const second = flight();
    gate.resolve();
    await first;
    await assert.rejects(second, /second failed/);
    await flight().catch(() => {});
    assert.equal(n, 3);
  });

  it('survives a synchronous throw in run', async () => {
    let n = 0;
    const flight = createSingleFlight((() => {
      if (n++ === 0) throw new Error('sync');
      return Promise.resolve();
    }) as () => Promise<void>);
    await assert.rejects(flight(), /sync/);
    await flight();
    assert.equal(n, 2);
  });
});

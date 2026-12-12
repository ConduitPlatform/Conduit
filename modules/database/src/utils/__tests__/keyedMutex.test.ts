import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { KeyedMutex } from '../keyedMutex.js';

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>(r => setImmediate(r));

describe('KeyedMutex', () => {
  it('runs tasks of one key strictly in call order, one at a time', async () => {
    const mutex = new KeyedMutex();
    const log: string[] = [];
    const gates = [deferred(), deferred(), deferred()];
    const runs = gates.map((gate, i) =>
      mutex.runExclusive('A', async () => {
        log.push(`start${i}`);
        await gate.promise;
        log.push(`end${i}`);
        return i;
      }),
    );
    await tick();
    expect(log).toEqual(['start0']);
    gates[0].resolve();
    await tick();
    expect(log).toEqual(['start0', 'end0', 'start1']);
    gates[1].resolve();
    gates[2].resolve();
    await expect(Promise.all(runs)).resolves.toEqual([0, 1, 2]);
    expect(log).toEqual(['start0', 'end0', 'start1', 'end1', 'start2', 'end2']);
  });

  it('runs different keys in parallel', async () => {
    const mutex = new KeyedMutex();
    const started: string[] = [];
    const gate = deferred();
    const a = mutex.runExclusive('A', async () => {
      started.push('A');
      await gate.promise;
    });
    const b = mutex.runExclusive('B', async () => {
      started.push('B');
      await gate.promise;
    });
    await tick();
    expect(started).toEqual(['A', 'B']);
    gate.resolve();
    await Promise.all([a, b]);
  });

  it('releases the key when a task rejects, and propagates the error', async () => {
    const mutex = new KeyedMutex();
    const first = mutex.runExclusive('A', async () => {
      throw new Error('boom');
    });
    const second = mutex.runExclusive('A', async () => 'ok');
    await expect(first).rejects.toThrow('boom');
    await expect(second).resolves.toBe('ok');
  });

  it('releases the key when a task throws synchronously', async () => {
    const mutex = new KeyedMutex();
    const first = mutex.runExclusive('A', () => {
      throw new Error('sync');
    });
    await expect(first).rejects.toThrow('sync');
    await expect(mutex.runExclusive('A', async () => 1)).resolves.toBe(1);
    expect(mutex.size).toBe(0);
  });

  it('leaves no entries behind once idle', async () => {
    const mutex = new KeyedMutex();
    const gate = deferred();
    const runs = [
      mutex.runExclusive('A', () => gate.promise),
      mutex.runExclusive('A', async () => undefined),
      mutex.runExclusive('B', async () => undefined),
    ];
    expect(mutex.size).toBe(2);
    gate.resolve();
    await Promise.all(runs);
    expect(mutex.size).toBe(0);
    await mutex
      .runExclusive('C', async () => {
        throw new Error('x');
      })
      .catch(() => undefined);
    expect(mutex.size).toBe(0);
  });

  it('keeps the entry while a waiter is queued behind a finished task', async () => {
    const mutex = new KeyedMutex();
    const gate = deferred();
    const first = mutex.runExclusive('A', () => gate.promise);
    const second = mutex.runExclusive('A', async () => 'second');
    gate.resolve();
    await first;
    expect(await second).toBe('second');
    expect(mutex.size).toBe(0);
  });
});

describe('KeyedMutex slow wait hook', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  const flush = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  it('reports a waiter queued past the limit once, and keeps the lock', async () => {
    jest.useFakeTimers();
    const slow: string[] = [];
    const mutex = new KeyedMutex({
      slowWaitMs: 30000,
      onSlowWait: key => slow.push(key),
    });
    const gate = deferred();
    const ran: string[] = [];
    const first = mutex.runExclusive('A', async () => {
      ran.push('first');
      await gate.promise;
    });
    const second = mutex.runExclusive('A', async () => {
      ran.push('second');
    });
    await flush();
    jest.advanceTimersByTime(29999);
    expect(slow).toEqual([]);
    jest.advanceTimersByTime(1);
    expect(slow).toEqual(['A']);
    jest.advanceTimersByTime(120000);
    expect(slow).toEqual(['A']);
    // no timeout: the second one still has not run, and runs once the first is done
    expect(ran).toEqual(['first']);
    gate.resolve();
    await Promise.all([first, second]);
    expect(ran).toEqual(['first', 'second']);
    expect(mutex.size).toBe(0);
  });

  it('does not report the holder, a waiter that got the lock in time, or other keys', async () => {
    jest.useFakeTimers();
    const slow: string[] = [];
    const mutex = new KeyedMutex({
      slowWaitMs: 30000,
      onSlowWait: key => slow.push(key),
    });
    const gate = deferred();
    const first = mutex.runExclusive('A', () => gate.promise);
    const second = mutex.runExclusive('A', async () => undefined);
    const other = mutex.runExclusive('B', () => gate.promise);
    await flush();
    jest.advanceTimersByTime(10000);
    gate.resolve();
    await Promise.all([first, second, other]);
    jest.advanceTimersByTime(60000);
    expect(slow).toEqual([]);
  });

  it('a throwing hook does not break the waiter', async () => {
    jest.useFakeTimers();
    const mutex = new KeyedMutex({
      slowWaitMs: 1000,
      onSlowWait: () => {
        throw new Error('hook');
      },
    });
    const gate = deferred();
    const first = mutex.runExclusive('A', () => gate.promise);
    const second = mutex.runExclusive('A', async () => 'ok');
    await flush();
    jest.advanceTimersByTime(5000);
    gate.resolve();
    await first;
    await expect(second).resolves.toBe('ok');
  });
});

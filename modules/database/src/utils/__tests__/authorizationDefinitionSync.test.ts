import { describe, expect, it } from '@jest/globals';
import { AuthorizationDefinitionSync } from '../authorizationDefinitionSync.js';

function setup(failures: number, available: () => boolean = () => true) {
  const sleeps: number[] = [];
  const logs: string[] = [];
  let calls = 0;
  let registeredCount = 0;
  const sync = new AuthorizationDefinitionSync({
    register: async () => {
      calls++;
      if (calls <= failures) throw new Error('authorization unreachable');
    },
    isAvailable: available,
    sleep: async ms => {
      sleeps.push(ms);
    },
    onRegistered: () => registeredCount++,
    log: m => logs.push(m),
    initialDelayMs: 100,
    maxDelayMs: 350,
  });
  return { sync, sleeps, logs, calls: () => calls, registered: () => registeredCount };
}

describe('AuthorizationDefinitionSync', () => {
  it('marks registered only after a successful pass', async () => {
    const t = setup(0);
    expect(t.sync.isRegistered).toBe(false);
    await t.sync.request();
    expect(t.sync.isRegistered).toBe(true);
    expect(t.registered()).toBe(1);
  });

  it('retries with a capped backoff until it succeeds, never rejecting', async () => {
    const t = setup(4);
    await expect(t.sync.request()).resolves.toBeUndefined();
    expect(t.calls()).toBe(5);
    expect(t.sleeps).toEqual([100, 200, 350, 350]);
    expect(t.logs).toHaveLength(4);
    expect(t.sync.isRegistered).toBe(true);
  });

  it('stops retrying when authorization is no longer available', async () => {
    let up = true;
    const t = setup(100, () => up);
    const originalSleep = t.sleeps.push.bind(t.sleeps);
    t.sleeps.push = (...a: number[]) => {
      up = false;
      return originalSleep(...a);
    };
    await t.sync.request();
    expect(t.calls()).toBe(1);
    expect(t.sync.isRegistered).toBe(false);
  });

  it('joins a request made while a run is in flight, with one more pass', async () => {
    const t = setup(0);
    const first = t.sync.request();
    const second = t.sync.request();
    await Promise.all([first, second]);
    expect(t.calls()).toBe(2);
  });

  it('can be requested again after a run ended', async () => {
    const t = setup(0);
    await t.sync.request();
    await t.sync.request();
    expect(t.calls()).toBe(2);
  });
});

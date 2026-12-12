import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isPermanentRegistrationError,
  registerWithRetry,
  registrationRetryDelayForError,
  registrationRetryDelayMs,
} from './registrationRetry.ts';

const sleeps: number[] = [];
const sleep = async (ms: number) => {
  sleeps.push(ms);
};

describe('registerWithRetry', () => {
  it('retries transient errors with capped backoff until it succeeds', async () => {
    sleeps.length = 0;
    let calls = 0;
    const result = await registerWithRetry({
      register: async () => {
        if (++calls <= 8) throw Object.assign(new Error('down'), { code: 14 });
      },
      sleep,
      shouldStop: () => false,
    });
    assert.equal(result, true);
    assert.equal(calls, 9);
    assert.deepEqual(sleeps, [500, 1000, 2000, 4000, 8000, 10000, 10000, 10000]);
  });

  it('retries errors without a status code (core down, not connected yet)', async () => {
    let calls = 0;
    const result = await registerWithRetry({
      register: async () => {
        if (++calls === 1) throw new Error('Cannot read properties of undefined');
      },
      sleep,
      shouldStop: () => false,
    });
    assert.equal(result, true);
  });

  it('throws permanent errors without retrying', async () => {
    for (const code of [7, 16, 3]) {
      let calls = 0;
      await assert.rejects(
        registerWithRetry({
          register: async () => {
            calls++;
            throw Object.assign(new Error('nope'), { code });
          },
          sleep,
          shouldStop: () => false,
        }),
        /nope/,
      );
      assert.equal(calls, 1);
    }
  });

  it('stops retrying once shutdown began', async () => {
    let stop = false;
    let calls = 0;
    const result = await registerWithRetry({
      register: async () => {
        calls++;
        throw new Error('down');
      },
      sleep: async () => {
        stop = true;
      },
      shouldStop: () => stop,
    });
    assert.equal(result, false);
    assert.equal(calls, 1);
  });

  it('reports each retry', async () => {
    const seen: number[] = [];
    let calls = 0;
    await registerWithRetry({
      register: async () => {
        if (++calls < 3) throw new Error('x');
      },
      sleep,
      shouldStop: () => false,
      onRetry: (_e, attempt) => seen.push(attempt),
    });
    assert.deepEqual(seen, [0, 1]);
  });
});

describe('helpers', () => {
  it('classifies permanent errors', () => {
    assert.equal(isPermanentRegistrationError({ code: 7 }), true);
    assert.equal(isPermanentRegistrationError({ code: 14 }), false);
    assert.equal(isPermanentRegistrationError(new Error('x')), false);
    assert.equal(isPermanentRegistrationError(undefined), false);
  });

  it('caps the delay', () => {
    assert.equal(registrationRetryDelayMs(0), 500);
    assert.equal(registrationRetryDelayMs(1000), 10000);
  });
});

describe('registrationRetryDelayForError', () => {
  const internal = Object.assign(new Error('ADMIN_ROUTE_REGISTRATION_FAILED'), {
    code: 13,
  });
  const unavailable = Object.assign(new Error('down'), { code: 14 });

  it('keeps the short cap for an unreachable receiver', () => {
    for (let attempt = 0; attempt < 12; attempt++) {
      assert.equal(
        registrationRetryDelayForError(attempt, unavailable),
        registrationRetryDelayMs(attempt),
      );
    }
    assert.equal(registrationRetryDelayForError(9, undefined), 10_000);
  });

  it('backs off further, to 60s, for a receiver that keeps answering INTERNAL', () => {
    const delays = Array.from({ length: 10 }, (_, i) =>
      registrationRetryDelayForError(i, internal),
    );
    assert.deepEqual(
      delays,
      [500, 1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000],
    );
  });
});

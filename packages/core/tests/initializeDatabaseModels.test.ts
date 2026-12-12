import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DB_INIT_ERROR_AFTER_MS,
  initializeDatabaseModels,
} from '../src/utils/initializeDatabaseModels.ts';
import { retryUntilSuccess } from '../src/utils/retryUntilSuccess.ts';

function setup(failures: unknown[], onReady: () => Promise<unknown> = async () => {}) {
  const logs: [string, string | Error][] = [];
  let clock = 0;
  let readyCalls = 0;
  let initCalls = 0;
  const readyAtInitFailures: number[] = [];
  const run = (extra: { stepMs?: number } = {}) =>
    initializeDatabaseModels({
      retry: retryUntilSuccess,
      initializeModels: async () => {
        if (initCalls < failures.length) throw failures[initCalls++];
        initCalls++;
      },
      onReady: () => {
        readyCalls++;
        readyAtInitFailures.push(initCalls);
        return onReady();
      },
      logger: {
        log: m => logs.push(['log', m]),
        warn: m => logs.push(['warn', m]),
        error: m => logs.push(['error', m]),
      },
      now: () => clock,
      sleep: async ms => {
        clock += extra.stepMs ?? ms;
      },
    });
  return { run, logs, ready: () => readyCalls, readyAtInitFailures };
}

describe('initializeDatabaseModels', () => {
  it('calls onReady once, only after initializeModels succeeded', async () => {
    const t = setup([new Error('a'), new Error('b')]);
    await t.run();
    assert.equal(t.ready(), 1);
    assert.deepEqual(t.readyAtInitFailures, [3]);
  });

  it('warns under 30s and errors from 30s, also logging the error object', async () => {
    const err = new Error('boom');
    const t = setup([err, err, err]);
    await t.run({ stepMs: DB_INIT_ERROR_AFTER_MS / 2 });
    const levels = t.logs.filter(l => /failed/.test(String(l[1]))).map(l => l[0]);
    // elapsed at each failure: 0, 15s, 30s
    assert.deepEqual(levels, ['warn', 'warn', 'error']);
    assert.ok(t.logs.some(l => l[0] === 'error' && l[1] === err));
    assert.equal(t.logs.filter(l => l[1] instanceof Error).length, 1);
  });

  it('includes the reason for a non-Error rejection', async () => {
    const t = setup(['socket closed']);
    await t.run();
    assert.match(
      String(t.logs[0][1]),
      /^Database model initialization failed \(attempt 1\), retrying in 1000ms: socket closed$/,
    );
  });

  it('logs "initialized after N attempts" only when there were failures', async () => {
    const withFailures = setup([new Error('a'), new Error('b')]);
    await withFailures.run();
    assert.ok(
      withFailures.logs.some(
        l => l[0] === 'log' && l[1] === 'Database models initialized after 3 attempts',
      ),
    );
    const clean = setup([]);
    await clean.run();
    assert.deepEqual(clean.logs, []);
  });

  it('propagates an onReady rejection', async () => {
    const t = setup([], async () => {
      throw new Error('handleDatabase failed');
    });
    await assert.rejects(t.run(), /handleDatabase failed/);
  });
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import './resolveTsSources.ts';

const { createGatedHandlers, assertSameRpcNames } =
  await import('../src/utils/gatedHandlers.ts');
const { CONFIG_RPCS } = await import('../src/utils/rpcNames.ts');
const { subscribeBounded } = await import('../src/utils/boundedSubscribe.ts');
const { retryBounded } = await import('../src/utils/retryBounded.ts');
const { shouldWaitForDbSync } = await import('../src/utils/dbSyncWait.ts');
const { coreHealthStatus } = await import('../src/utils/coreHealth.ts');
const { isRemoteReconcileStale } = await import('../src/utils/reconcileFlag.ts');
const { withTimeout, TimeoutError } = await import('../src/utils/withTimeout.ts');

describe('createGatedHandlers', () => {
  it('answers UNAVAILABLE to unary calls until the handlers exist', () => {
    const ref: { real?: Record<string, (...args: any[]) => unknown> } = {};
    const gated = createGatedHandlers(['get'], () => ref.real);
    const answers: unknown[] = [];
    gated.get({}, (err: unknown) => answers.push(err));
    assert.equal((answers[0] as { code: number }).code, 14);
    ref.real = {
      get: (call: unknown, cb: (e: unknown, r: unknown) => void) =>
        cb(null, { ok: call }),
    };
    gated.get('req', (err: unknown, res: unknown) => answers.push([err, res]));
    assert.deepEqual(answers[1], [null, { ok: 'req' }]);
  });

  it('fails a stream with UNAVAILABLE and passes it through once ready', () => {
    const ref: { real?: Record<string, (...args: any[]) => unknown> } = {};
    const gated = createGatedHandlers(['watchModules'], () => ref.real);
    const errors: unknown[] = [];
    const call = { emit: (event: string, err: unknown) => errors.push([event, err]) };
    gated.watchModules(call);
    assert.equal((errors[0] as [string, { code: number }])[0], 'error');
    assert.equal((errors[0] as [string, { code: number }])[1].code, 14);
    const seen: unknown[] = [];
    ref.real = { watchModules: (c: unknown) => seen.push(c) };
    gated.watchModules(call);
    assert.deepEqual(seen, [call]);
  });

  it('resolves the real handlers once, not per call', () => {
    let resolved = 0;
    const real = {
      get: (_call: unknown, cb: (e: unknown, r: unknown) => void) => cb(null, 1),
    };
    const gated = createGatedHandlers(['get'], () => {
      resolved++;
      return resolved > 1 ? real : undefined; // not ready on the first call
    });
    gated.get({}, () => {});
    assert.equal(resolved, 1);
    for (let i = 0; i < 5; i++) gated.get({}, () => {});
    assert.equal(resolved, 2, 'cached after the first ready call');
  });

  it('creates one handler per name', () => {
    assert.deepEqual(Object.keys(createGatedHandlers(['a', 'b'], () => undefined)), [
      'a',
      'b',
    ]);
  });
});

describe('coreHealthStatus', () => {
  const SERVING = 1;
  const UNKNOWN = 0;
  const SERVICE_UNKNOWN = 3;

  it('liveness is SERVING from the first answer', () => {
    assert.equal(
      coreHealthStatus('liveness', { ready: false, bootstrapState: UNKNOWN }),
      SERVING,
    );
  });

  it('readiness follows readiness only', () => {
    assert.equal(
      coreHealthStatus('readiness', { ready: false, bootstrapState: SERVING }),
      UNKNOWN,
    );
    assert.equal(
      coreHealthStatus('readiness', { ready: true, bootstrapState: SERVING }),
      SERVING,
    );
  });

  it('the empty name and core services follow the bootstrap state', () => {
    for (const name of ['', 'conduit.core.Config', 'Admin']) {
      assert.equal(
        coreHealthStatus(name, { ready: false, bootstrapState: UNKNOWN }),
        UNKNOWN,
      );
      assert.equal(
        coreHealthStatus(name, { ready: true, bootstrapState: SERVING }),
        SERVING,
      );
    }
  });

  it('unknown names are SERVICE_UNKNOWN', () => {
    assert.equal(
      coreHealthStatus('nope', { ready: true, bootstrapState: SERVING }),
      SERVICE_UNKNOWN,
    );
  });
});

describe('isRemoteReconcileStale', () => {
  const base = { localReconciling: false, remoteSince: 1000, now: 1000 };

  it('trusts a remote flag for 15s, then not', () => {
    assert.equal(isRemoteReconcileStale({ ...base, now: 1000 + 14_999 }), false);
    assert.equal(isRemoteReconcileStale({ ...base, now: 1000 + 15_000 }), true);
  });

  it('never calls a local reconcile stale', () => {
    assert.equal(
      isRemoteReconcileStale({ ...base, localReconciling: true, now: 10 ** 9 }),
      false,
    );
  });

  it('a flag with no remote timestamp is not stale', () => {
    assert.equal(
      isRemoteReconcileStale({ ...base, remoteSince: undefined, now: 10 ** 9 }),
      false,
    );
  });

  it('honours a custom age', () => {
    assert.equal(isRemoteReconcileStale({ ...base, now: 1500, maxAgeMs: 500 }), true);
  });
});

describe('withTimeout', () => {
  it('passes results and errors through', async () => {
    assert.equal(await withTimeout('x', async () => 5, 1000), 5);
    await assert.rejects(
      withTimeout('x', async () => Promise.reject(new Error('boom')), 1000),
      /boom/,
    );
    await assert.rejects(
      withTimeout(
        'x',
        () => {
          throw new Error('sync');
        },
        1000,
      ),
      /sync/,
    );
  });

  it('rejects an operation that never settles', async () => {
    await assert.rejects(
      withTimeout('reading state', () => new Promise(() => {}), 10),
      (e: Error) =>
        e instanceof TimeoutError && /reading state timed out/.test(e.message),
    );
  });
});

describe('Config RPC list', () => {
  it('names the rpcs of the Config service in core.proto', () => {
    const proto = readFileSync(
      fileURLToPath(new URL('../src/core.proto', import.meta.url)),
      'utf8',
    );
    const service = /service Config \{([\s\S]*?)\n\}/.exec(proto)![1];
    const rpcs = [...service.matchAll(/rpc\s+(\w+)\s*\(/g)].map(
      m => m[1][0].toLowerCase() + m[1].slice(1),
    );
    assert.deepEqual([...CONFIG_RPCS].sort(), rpcs.sort());
  });

  it('assertSameRpcNames passes for matching names and throws on drift', () => {
    const handlers = { a: () => {}, b: () => {} };
    assertSameRpcNames(['a', 'b'], handlers);
    assert.throws(
      () => assertSameRpcNames(['a', 'b', 'c'], handlers),
      /no handler for: c/,
    );
    assert.throws(() => assertSameRpcNames(['a'], handlers), /not gated: b/);
  });
});

describe('subscribeBounded', () => {
  it('is true once the subscription is acknowledged', async () => {
    const failures: unknown[] = [];
    assert.equal(
      await subscribeBounded({
        subscribe: async () => {},
        timeoutMs: 1000,
        onFailure: e => failures.push(e),
      }),
      true,
    );
    assert.deepEqual(failures, []);
  });

  it('gives up on a subscription that never answers, without throwing', async () => {
    const failures: unknown[] = [];
    assert.equal(
      await subscribeBounded({
        subscribe: () => new Promise<void>(() => {}),
        timeoutMs: 10,
        onFailure: e => failures.push(e),
      }),
      false,
    );
    assert.equal(failures.length, 1);
  });

  it('reports a failed subscription instead of throwing', async () => {
    const failures: unknown[] = [];
    assert.equal(
      await subscribeBounded({
        subscribe: () => Promise.reject(new Error('closed')),
        timeoutMs: 1000,
        onFailure: e => failures.push(e),
      }),
      false,
    );
    assert.equal(failures.length, 1);
  });
});

describe('retryBounded', () => {
  const sleeps: number[] = [];
  const sleep = async (ms: number) => void sleeps.push(ms);

  it('returns at once on success', async () => {
    sleeps.length = 0;
    assert.equal(
      await retryBounded(async () => 7, { attempts: 5, delayMs: 1000, sleep }),
      7,
    );
    assert.deepEqual(sleeps, []);
  });

  it('retries until it succeeds, one delay between attempts', async () => {
    sleeps.length = 0;
    let calls = 0;
    const retried: number[] = [];
    const result = await retryBounded(
      async () => {
        if (++calls < 3) throw new Error('not registered');
        return 'ok';
      },
      { attempts: 5, delayMs: 1000, sleep, onRetry: a => retried.push(a) },
    );
    assert.equal(result, 'ok');
    assert.deepEqual(sleeps, [1000, 1000]);
    assert.deepEqual(retried, [1, 2]);
  });

  it('gives up after the last attempt with the last error', async () => {
    sleeps.length = 0;
    let calls = 0;
    await assert.rejects(
      retryBounded(
        async () => {
          throw new Error(`attempt ${++calls}`);
        },
        { attempts: 5, delayMs: 1000, sleep },
      ),
      /attempt 5/,
    );
    assert.equal(calls, 5);
    assert.equal(sleeps.length, 4);
  });

  it('a throwing onRetry does not end the retries', async () => {
    let calls = 0;
    const result = await retryBounded(
      async () => {
        if (++calls < 2) throw new Error('x');
        return 1;
      },
      {
        attempts: 3,
        delayMs: 1,
        sleep,
        onRetry: () => {
          throw new Error('logger down');
        },
      },
    );
    assert.equal(result, 1);
  });
});

describe('shouldWaitForDbSync', () => {
  it('waits while the database is registered, serving or not', () => {
    assert.equal(shouldWaitForDbSync({ databaseRegistered: true }), true);
  });

  it('does not wait when there is no database module (core alone in local dev)', () => {
    assert.equal(shouldWaitForDbSync({ databaseRegistered: false }), false);
  });
});

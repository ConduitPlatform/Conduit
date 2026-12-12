import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import './resolveTsSources.ts';

const { createGatedHandlers } = await import('../src/utils/gatedHandlers.ts');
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

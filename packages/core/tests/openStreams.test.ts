import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import './resolveTsSources.ts';

const { createOpenStreams, tryShutdownThenEndStreams } =
  await import('../src/utils/openStreams.ts');

const makeCall = (log: string[] = [], name = 'c') => ({
  ended: 0,
  end() {
    this.ended++;
    log.push(`end ${name}`);
  },
});

describe('createOpenStreams', () => {
  it('ends every open call once and forgets them', () => {
    const streams = createOpenStreams<ReturnType<typeof makeCall>>();
    const a = makeCall();
    const b = makeCall();
    streams.add(a);
    streams.add(b);
    streams.endAll();
    streams.endAll();
    assert.equal(a.ended, 1);
    assert.equal(b.ended, 1);
    assert.equal(streams.isOpen(a), false);
  });

  it('does not end a call that was removed (cancelled/closed/errored)', () => {
    const streams = createOpenStreams<ReturnType<typeof makeCall>>();
    const a = makeCall();
    streams.add(a);
    streams.remove(a);
    streams.remove(a);
    assert.equal(streams.isOpen(a), false);
    streams.endAll();
    assert.equal(a.ended, 0);
  });

  it('ends a call that arrives after endAll, and does not keep it', () => {
    const streams = createOpenStreams<ReturnType<typeof makeCall>>();
    streams.endAll();
    const late = makeCall();
    assert.equal(streams.add(late), false);
    assert.equal(late.ended, 1);
    assert.equal(streams.isOpen(late), false);
  });

  it('keeps ending the others when one call throws', () => {
    const streams = createOpenStreams<{ end(): void }>();
    let ended = 0;
    streams.add({
      end() {
        throw new Error('already finished');
      },
    });
    streams.add({ end: () => ended++ });
    streams.endAll();
    assert.equal(ended, 1);
  });
});

describe('tryShutdownThenEndStreams', () => {
  it('starts tryShutdown, then ends the streams, and resolves without force', async () => {
    const log: string[] = [];
    let finishUnary!: () => void;
    const unary = new Promise<void>(resolve => (finishUnary = resolve));
    const streams = createOpenStreams<ReturnType<typeof makeCall>>();
    streams.add(makeCall(log, 'watch'));
    const attempt = tryShutdownThenEndStreams(
      () => {
        log.push('tryShutdown started');
        // like grpc: completes once the unary calls are done AND the streams ended
        return unary.then(() => {
          log.push('unary done');
        });
      },
      () => streams.endAll(),
    ).then(() => {
      log.push('resolved');
    });
    assert.deepEqual(log, ['tryShutdown started', 'end watch']);
    finishUnary();
    await attempt;
    assert.deepEqual(log, ['tryShutdown started', 'end watch', 'unary done', 'resolved']);
  });

  it('ends the streams and rejects when tryShutdown throws synchronously', async () => {
    let ended = false;
    await assert.rejects(
      tryShutdownThenEndStreams(
        () => {
          throw new Error('boom');
        },
        () => {
          ended = true;
        },
      ),
      /boom/,
    );
    assert.equal(ended, true);
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  deferDuplicatesSubscribe,
  deferSubscribeUntilReady,
} from './deferSubscribeUntilReady.js';

class FakeClient extends EventEmitter {
  status = 'connect';
  calls: unknown[][] = [];
  result: Promise<unknown> = Promise.resolve('OK');
  subscribe(...args: unknown[]) {
    this.calls.push(args);
    return this.result;
  }
  duplicate() {
    return new FakeClient();
  }
  becomeReady() {
    this.status = 'ready';
    this.emit('ready');
  }
}

describe('deferSubscribeUntilReady', () => {
  it('holds SUBSCRIBE back until the client is ready', async () => {
    const c = deferSubscribeUntilReady(new FakeClient());
    const p = c.subscribe(['a', 'b']);
    assert.equal(c.calls.length, 0);
    c.becomeReady();
    assert.equal(await p, 'OK');
    assert.deepEqual(c.calls, [[['a', 'b']]]);
  });

  it('keeps the order of several early subscribes', async () => {
    const c = deferSubscribeUntilReady(new FakeClient());
    const first = c.subscribe('1');
    const second = c.subscribe('2');
    c.becomeReady();
    await Promise.all([first, second]);
    assert.deepEqual(c.calls, [['1'], ['2']]);
  });

  it('subscribes at once on a ready client', async () => {
    const c = new FakeClient();
    c.status = 'ready';
    deferSubscribeUntilReady(c);
    await c.subscribe('x');
    assert.deepEqual(c.calls, [['x']]);
  });

  it('reports a rejected subscribe instead of leaving it unhandled', async () => {
    const c = new FakeClient();
    c.status = 'ready';
    c.result = Promise.reject(new Error('refused'));
    const seen: string[] = [];
    deferSubscribeUntilReady(c, e => seen.push(e.message));
    await c.subscribe('x').catch(() => {});
    await new Promise(r => setImmediate(r));
    assert.deepEqual(seen, ['refused']);
  });
});

describe('deferDuplicatesSubscribe', () => {
  it('wraps duplicates and leaves the base client alone', () => {
    const base = new FakeClient();
    const baseSubscribe = base.subscribe;
    deferDuplicatesSubscribe(base);
    assert.equal(base.subscribe, baseSubscribe);
    const dup = base.duplicate();
    dup.subscribe('x');
    assert.equal(dup.calls.length, 0);
    dup.becomeReady();
    assert.equal(dup.calls.length, 1);
  });
});

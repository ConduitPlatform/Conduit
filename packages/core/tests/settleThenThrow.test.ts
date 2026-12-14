import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { settleThenThrow } from '../src/utils/settleThenThrow.ts';

describe('settleThenThrow', () => {
  it('resolves when every promise resolves', async () => {
    await settleThenThrow([Promise.resolve(1), Promise.resolve(2)]);
  });

  it('rejects with the first rejection reason only after all promises settled', async () => {
    let slowDone = false;
    const slow = new Promise<void>(resolve =>
      setImmediate(() => {
        slowDone = true;
        resolve();
      }),
    );
    const first = new Error('first');
    await assert.rejects(
      settleThenThrow([Promise.reject(first), slow, Promise.reject(new Error('second'))]),
      err => err === first,
    );
    assert.equal(slowDone, true);
  });
});

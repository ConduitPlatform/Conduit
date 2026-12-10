import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertFilesAccessible } from './attachments.js';

describe('assertFilesAccessible', () => {
  it('accepts missing or empty file lists without storage', async () => {
    await assertFilesAccessible(null, undefined, 'u1');
    await assertFilesAccessible(null, [], 'u1');
  });

  it('rejects files when storage is unavailable', async () => {
    await assert.rejects(assertFilesAccessible(null, ['f1'], 'u1'));
  });

  it('checks each file with the sender context', async () => {
    const calls: unknown[] = [];
    const storage = {
      async getFile(id: string, userId?: string) {
        calls.push([id, userId]);
        return { id };
      },
    };
    await assertFilesAccessible(storage, ['f1', 'f2', 'f1'], 'u1');
    assert.deepEqual(calls, [
      ['f1', 'u1'],
      ['f2', 'u1'],
    ]);
  });

  it('rejects when storage refuses a file', async () => {
    const storage = {
      async getFile(id: string) {
        if (id === 'f2') throw new Error('forbidden');
        return { id };
      },
    };
    await assert.rejects(assertFilesAccessible(storage, ['f1', 'f2'], 'u1'));
  });

  it('rejects malformed lists', async () => {
    const storage = {
      async getFile() {
        return {};
      },
    };
    await assert.rejects(assertFilesAccessible(storage, 'f1', 'u1'));
    await assert.rejects(assertFilesAccessible(storage, [1], 'u1'));
  });
});

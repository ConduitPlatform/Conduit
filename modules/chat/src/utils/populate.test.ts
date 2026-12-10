import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  clampPagination,
  MESSAGE_POPULATE_ALLOW_LIST,
  ROOM_POPULATE_ALLOW_LIST,
  sanitizePopulate,
} from './populate.js';

describe('sanitizePopulate', () => {
  it('returns undefined when nothing is requested', () => {
    assert.equal(sanitizePopulate(undefined, ROOM_POPULATE_ALLOW_LIST), undefined);
    assert.equal(sanitizePopulate([], ROOM_POPULATE_ALLOW_LIST), undefined);
    assert.equal(sanitizePopulate('', ROOM_POPULATE_ALLOW_LIST), undefined);
  });

  it('accepts allowed room paths as array or comma separated string', () => {
    assert.deepEqual(
      sanitizePopulate(['participants', 'creator'], ROOM_POPULATE_ALLOW_LIST),
      ['participants', 'creator'],
    );
    assert.deepEqual(sanitizePopulate('participants,creator', ROOM_POPULATE_ALLOW_LIST), [
      'participants',
      'creator',
    ]);
  });

  it('accepts allowed message paths', () => {
    assert.deepEqual(
      sanitizePopulate(['senderUser', 'readBy', 'room'], MESSAGE_POPULATE_ALLOW_LIST),
      ['senderUser', 'readBy', 'room'],
    );
  });

  it('rejects nested and unknown paths', () => {
    assert.throws(() =>
      sanitizePopulate(['room.participants'], MESSAGE_POPULATE_ALLOW_LIST),
    );
    assert.throws(() => sanitizePopulate('files', MESSAGE_POPULATE_ALLOW_LIST));
    assert.throws(() => sanitizePopulate(['participants'], MESSAGE_POPULATE_ALLOW_LIST));
    assert.throws(() => sanitizePopulate([{ a: 1 }], ROOM_POPULATE_ALLOW_LIST));
  });
});

describe('clampPagination', () => {
  it('applies defaults', () => {
    assert.deepEqual(clampPagination(undefined, undefined), { skip: 0, limit: 25 });
  });

  it('caps the limit at 100', () => {
    assert.deepEqual(clampPagination(10, 5000), { skip: 10, limit: 100 });
  });

  it('replaces non-positive or invalid values', () => {
    assert.deepEqual(clampPagination(-5, 0), { skip: 0, limit: 25 });
    assert.deepEqual(clampPagination('abc', -1), { skip: 0, limit: 25 });
    assert.deepEqual(clampPagination(NaN, Infinity), { skip: 0, limit: 25 });
  });

  it('keeps values within bounds', () => {
    assert.deepEqual(clampPagination(20, 50), { skip: 20, limit: 50 });
  });
});

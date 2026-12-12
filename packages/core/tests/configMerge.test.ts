import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mergeWithStoredConfig } from '../src/utils/configMerge.ts';

describe('mergeWithStoredConfig', () => {
  it('is unchanged when the module config adds nothing to the stored one', () => {
    const stored = { a: 1, nested: { b: 2, list: [1, 2] } };
    const result = mergeWithStoredConfig({ a: 9, nested: { b: 3 } }, stored);
    assert.equal(result.changed, false);
    assert.deepEqual(result.merged, stored);
  });

  it('is unchanged for an identical config, whatever the key order', () => {
    const result = mergeWithStoredConfig(
      { b: { y: 1, x: 2 }, a: 1 },
      { a: 1, b: { x: 2, y: 1 } },
    );
    assert.equal(result.changed, false);
  });

  it('is changed when the module declares a key the stored config lacks; stored values win', () => {
    const result = mergeWithStoredConfig({ a: 5, fresh: true }, { a: 1 });
    assert.equal(result.changed, true);
    assert.deepEqual(result.merged, { a: 1, fresh: true });
  });

  it('does not modify its inputs', () => {
    const live = { a: 5, fresh: { x: 1 } };
    const stored = { a: 1 };
    mergeWithStoredConfig(live, stored);
    assert.deepEqual(live, { a: 5, fresh: { x: 1 } });
    assert.deepEqual(stored, { a: 1 });
  });
});

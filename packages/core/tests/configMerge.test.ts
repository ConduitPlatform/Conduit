import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  mergeWithStoredConfig,
  needsConfigRouteRegistration,
} from '../src/utils/configMerge.ts';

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

describe('mergeWithStoredConfig arrays', () => {
  it('a stored array wins as a whole and is not padded with defaults', () => {
    const result = mergeWithStoredConfig({ list: [1, 2, 3] }, { list: [9] });
    assert.deepEqual(result.merged, { list: [9] });
    assert.equal(result.changed, false);
  });

  it('an empty stored array stays empty; nested arrays win too', () => {
    const result = mergeWithStoredConfig(
      { a: [1], n: { l: [1, 2] } },
      { a: [], n: { l: [5] } },
    );
    assert.deepEqual(result.merged, { a: [], n: { l: [5] } });
    assert.equal(result.changed, false);
  });

  it('an array the stored config lacks comes from the module', () => {
    const result = mergeWithStoredConfig({ list: [1, 2] }, {});
    assert.deepEqual(result.merged, { list: [1, 2] });
    assert.equal(result.changed, true);
  });

  it('does not share stored arrays with the result', () => {
    const stored = { list: [{ x: 1 }] };
    const result = mergeWithStoredConfig({}, stored);
    result.merged.list[0].x = 2;
    assert.equal(stored.list[0].x, 1);
  });
});

describe('needsConfigRouteRegistration', () => {
  const base = {
    override: false,
    configChanged: false,
    routesRegistered: true,
    previousSchema: { a: 1 },
    schema: { a: 1 },
  };

  it('skips an unchanged replay', () => {
    assert.equal(needsConfigRouteRegistration(base), false);
  });

  it('registers when anything differs or nothing was registered yet', () => {
    assert.equal(needsConfigRouteRegistration({ ...base, override: true }), true);
    assert.equal(needsConfigRouteRegistration({ ...base, configChanged: true }), true);
    assert.equal(
      needsConfigRouteRegistration({ ...base, routesRegistered: false }),
      true,
    );
    assert.equal(needsConfigRouteRegistration({ ...base, schema: { a: 2 } }), true);
    assert.equal(
      needsConfigRouteRegistration({ ...base, previousSchema: undefined }),
      true,
    );
  });
});

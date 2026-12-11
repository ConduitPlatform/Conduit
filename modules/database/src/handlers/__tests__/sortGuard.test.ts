import { describe, expect, it } from '@jest/globals';
import { assertSortableFields, constructSortObj } from '../utils.js';

const fields = {
  title: { type: 'String' },
  secret: { type: 'String', select: false },
  profile: {
    type: { age: { type: 'Number' }, token: { type: 'String', select: false } },
  },
  nested: { inner: { type: 'String' } },
};

describe('constructSortObj', () => {
  it('treats only a leading dash as descending', () => {
    expect(constructSortObj(['title', '-createdAt', 'a-b'])).toEqual({
      title: 1,
      createdAt: -1,
      'a-b': 1,
    });
  });

  it('ignores empty entries', () => {
    expect(constructSortObj([' ', '-', 'title'])).toEqual({ title: 1 });
  });
});

describe('assertSortableFields', () => {
  it('accepts declared fields and system fields', () => {
    expect(() =>
      assertSortableFields({ title: 1, _id: -1, createdAt: 1, 'profile.age': 1 }, fields),
    ).not.toThrow();
    expect(() => assertSortableFields({ 'nested.inner': 1 }, fields)).not.toThrow();
    expect(() => assertSortableFields(undefined, fields)).not.toThrow();
  });

  it('rejects hidden and unknown fields', () => {
    expect(() => assertSortableFields({ secret: 1 }, fields)).toThrow();
    expect(() => assertSortableFields({ missing: 1 }, fields)).toThrow();
    expect(() => assertSortableFields({ 'profile.token': 1 }, fields)).toThrow();
    expect(() => assertSortableFields({ 'title.x': 1 }, fields)).toThrow();
  });
});

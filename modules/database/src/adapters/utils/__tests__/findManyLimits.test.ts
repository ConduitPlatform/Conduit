import { describe, expect, it } from '@jest/globals';
import { status } from '@grpc/grpc-js';
import {
  assertFindManyWithinCap,
  FIND_MANY_LARGE_RESULT_WARN_CHARS,
  isLargeFindManyResult,
  resolveFindManyLimit,
} from '../findManyLimits.js';

describe('resolveFindManyLimit', () => {
  it('leaves the request untouched when no cap is configured', () => {
    expect(resolveFindManyLimit(undefined, 0)).toEqual({ limit: undefined });
    expect(resolveFindManyLimit(50, 0)).toEqual({ limit: 50 });
    expect(resolveFindManyLimit(50, undefined)).toEqual({ limit: 50 });
  });

  it('keeps a requested limit that fits the cap', () => {
    expect(resolveFindManyLimit(25, 1000)).toEqual({ limit: 25 });
    expect(resolveFindManyLimit(1000, 1000)).toEqual({ limit: 1000 });
  });

  it('probes one document past the cap when no limit is requested', () => {
    expect(resolveFindManyLimit(undefined, 1000)).toEqual({ limit: 1001, cap: 1000 });
    expect(resolveFindManyLimit(0, 1000)).toEqual({ limit: 1001, cap: 1000 });
  });

  it('rejects a requested limit above the cap', () => {
    expect(() => resolveFindManyLimit(5000, 1000)).toThrow(
      expect.objectContaining({ code: status.RESOURCE_EXHAUSTED }),
    );
  });
});

describe('assertFindManyWithinCap', () => {
  it('accepts results up to the cap and uncapped reads', () => {
    expect(() => assertFindManyWithinCap([1, 2], 2)).not.toThrow();
    expect(() => assertFindManyWithinCap([1, 2, 3], undefined)).not.toThrow();
  });

  it('rejects results past the cap', () => {
    expect(() => assertFindManyWithinCap([1, 2, 3], 2)).toThrow(
      expect.objectContaining({ code: status.RESOURCE_EXHAUSTED }),
    );
  });
});

describe('isLargeFindManyResult', () => {
  it('flags only results above the warning size', () => {
    expect(isLargeFindManyResult('[]')).toBe(false);
    expect(isLargeFindManyResult('x'.repeat(FIND_MANY_LARGE_RESULT_WARN_CHARS + 1))).toBe(
      true,
    );
  });
});

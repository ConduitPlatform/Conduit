import { describe, expect, it } from '@jest/globals';
import {
  FIND_MANY_LARGE_RESULT_WARN_CHARS,
  isLargeFindManyResult,
} from '../findManyLimits.js';

describe('isLargeFindManyResult', () => {
  it('flags only results above the warning size', () => {
    expect(isLargeFindManyResult('[]')).toBe(false);
    expect(isLargeFindManyResult('x'.repeat(FIND_MANY_LARGE_RESULT_WARN_CHARS))).toBe(
      false,
    );
    expect(isLargeFindManyResult('x'.repeat(FIND_MANY_LARGE_RESULT_WARN_CHARS + 1))).toBe(
      true,
    );
  });
});

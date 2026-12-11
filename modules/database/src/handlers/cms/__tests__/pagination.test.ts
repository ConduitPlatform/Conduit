import { describe, expect, it } from '@jest/globals';
import { clampPage } from '../pagination.js';

describe('clampPage', () => {
  it('uses defaults when values are missing', () => {
    expect(clampPage(undefined, undefined)).toEqual({ skip: 0, limit: 25 });
  });

  it('falls back to the default for non-positive or non-numeric limits', () => {
    expect(clampPage(0, 0).limit).toBe(25);
    expect(clampPage(0, -5).limit).toBe(25);
    expect(clampPage(0, 'abc').limit).toBe(25);
    expect(clampPage(0, NaN).limit).toBe(25);
  });

  it('resets negative or non-numeric skip to 0', () => {
    expect(clampPage(-10, 5).skip).toBe(0);
    expect(clampPage('x', 5).skip).toBe(0);
    expect(clampPage('40', 5).skip).toBe(40);
  });

  it('caps the limit at the maximum', () => {
    expect(clampPage(0, 10_000).limit).toBe(100);
    expect(clampPage(0, '500', { maxLimit: 50 }).limit).toBe(50);
    expect(clampPage(0, 30, { maxLimit: 50 }).limit).toBe(30);
  });

  it('never defaults above the maximum', () => {
    expect(clampPage(0, 0, { defaultLimit: 25, maxLimit: 10 }).limit).toBe(10);
  });
});

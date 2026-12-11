import { describe, expect, it } from '@jest/globals';
import {
  containsLikePattern,
  escapeSqlLikePattern,
  normalizeLikePattern,
} from '../likePattern.js';

describe('normalizeLikePattern', () => {
  it('collapses repeated percent signs', () => {
    expect(normalizeLikePattern('%%%abc%%')).toBe('%abc%');
  });

  it('allows up to four wildcards', () => {
    expect(normalizeLikePattern('%a%b%c%d')).toBe('%a%b%c%d');
    expect(() => normalizeLikePattern('%a%b%c%d%e')).toThrow();
  });

  it('rejects patterns longer than 256 characters', () => {
    expect(normalizeLikePattern('a'.repeat(256))).toHaveLength(256);
    expect(() => normalizeLikePattern('a'.repeat(257))).toThrow();
  });

  it('rejects non-string patterns', () => {
    expect(() => normalizeLikePattern({ $ne: 1 })).toThrow();
  });
});

describe('escapeSqlLikePattern', () => {
  it('escapes underscore and backslash but keeps percent', () => {
    expect(escapeSqlLikePattern('a_b\\c%')).toBe('a\\_b\\\\c%');
  });
});

describe('containsLikePattern', () => {
  it('wraps the term and drops user wildcards', () => {
    expect(containsLikePattern('a%b')).toBe('%ab%');
  });

  it('always produces a pattern that passes validation', () => {
    expect(() =>
      normalizeLikePattern(containsLikePattern('x'.repeat(1000))),
    ).not.toThrow();
  });
});

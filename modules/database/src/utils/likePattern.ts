import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';

export const MAX_LIKE_PATTERN_LENGTH = 256;
export const MAX_LIKE_WILDCARDS = 4;

export function normalizeLikePattern(pattern: unknown): string {
  if (typeof pattern !== 'string') {
    throw new ModuleError({
      ...errors.LIKE_PATTERN_INVALID,
      message: 'Like pattern must be a string',
    });
  }
  if (pattern.length > MAX_LIKE_PATTERN_LENGTH) {
    throw new ModuleError({
      ...errors.LIKE_PATTERN_INVALID,
      message: `Like pattern cannot exceed ${MAX_LIKE_PATTERN_LENGTH} characters`,
    });
  }
  const collapsed = pattern.replace(/%+/g, '%');
  const wildcards = collapsed.split('%').length - 1;
  if (wildcards > MAX_LIKE_WILDCARDS) {
    throw new ModuleError({
      ...errors.LIKE_PATTERN_INVALID,
      message: `Like pattern cannot contain more than ${MAX_LIKE_WILDCARDS} wildcards`,
    });
  }
  return collapsed;
}

export function escapeSqlLikePattern(pattern: string): string {
  return pattern.replace(/[\\_]/g, match => `\\${match}`);
}

// the capped term always passes `normalizeLikePattern`; `_` and `\` are escaped by the adapters
export function containsLikePattern(value: unknown): string {
  const term = String(value ?? '')
    .replace(/%/g, '')
    .slice(0, MAX_LIKE_PATTERN_LENGTH - 2);
  return `%${term}%`;
}

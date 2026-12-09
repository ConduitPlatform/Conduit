import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';

/** Serialized findMany responses above this size are logged, so oversized reads can be traced to their caller. */
export const FIND_MANY_LARGE_RESULT_WARN_CHARS = 16 * 1024 * 1024;

export interface FindManyLimit {
  /** Limit to send to the database. Undefined when the read stays unbounded. */
  limit?: number;
  /** Set when the result has to be checked against the cap after the read. */
  cap?: number;
}

/**
 * Bounds a findMany by the configured document cap.
 * A read with no limit (or limit 0, which MongoDB treats as "no limit") fetches
 * one document past the cap, so an oversized result is detected without loading it whole.
 */
export function resolveFindManyLimit(
  requestedLimit: number | undefined | null,
  maxDocuments: number | undefined | null,
): FindManyLimit {
  const requested =
    typeof requestedLimit === 'number' && requestedLimit > 0 ? requestedLimit : undefined;
  const cap =
    typeof maxDocuments === 'number' && Number.isInteger(maxDocuments) && maxDocuments > 0
      ? maxDocuments
      : undefined;
  if (cap === undefined) return { limit: requestedLimit ?? undefined };
  if (requested !== undefined && requested <= cap) return { limit: requested };
  if (requested !== undefined) throw findManyLimitExceededError(cap);
  return { limit: cap + 1, cap };
}

export function assertFindManyWithinCap(docs: unknown, cap: number | undefined): void {
  if (cap === undefined || !Array.isArray(docs)) return;
  if (docs.length > cap) throw findManyLimitExceededError(cap);
}

export function findManyLimitExceededError(cap: number): ModuleError {
  return new ModuleError({
    ...errors.FIND_MANY_LIMIT_EXCEEDED,
    message: `findMany would return more than ${cap} documents; paginate with skip and limit`,
  });
}

export function isLargeFindManyResult(serialized: string): boolean {
  return serialized.length > FIND_MANY_LARGE_RESULT_WARN_CHARS;
}

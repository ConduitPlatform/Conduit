/** Serialized findMany responses above this size are logged, so oversized reads can be traced to their caller. */
export const FIND_MANY_LARGE_RESULT_WARN_CHARS = 16 * 1024 * 1024;

export function isLargeFindManyResult(serialized: string): boolean {
  return serialized.length > FIND_MANY_LARGE_RESULT_WARN_CHARS;
}

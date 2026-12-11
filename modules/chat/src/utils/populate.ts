import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';

export const ROOM_POPULATE_ALLOW_LIST = ['participants', 'creator'];
export const MESSAGE_POPULATE_ALLOW_LIST = ['senderUser', 'readBy', 'room'];

export const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 100;

/**
 * Normalizes a client supplied populate value (string, comma separated string or array)
 * and rejects any path outside the allow-list.
 */
export function sanitizePopulate(
  populate: unknown,
  allowList: string[],
): string[] | undefined {
  if (populate === undefined || populate === null || populate === '') return undefined;
  let paths: unknown[];
  if (Array.isArray(populate)) {
    paths = populate;
  } else if (typeof populate === 'string') {
    paths = populate.split(',');
  } else {
    throw new ModuleError(errors.INVALID_POPULATE);
  }
  const result: string[] = [];
  for (const entry of paths) {
    if (typeof entry !== 'string') throw new ModuleError(errors.INVALID_POPULATE);
    const path = entry.trim();
    if (path === '') continue;
    if (!allowList.includes(path)) {
      throw new ModuleError({
        ...errors.INVALID_POPULATE,
        message: `Cannot populate '${path}', allowed: ${allowList.join(', ')}`,
      });
    }
    if (!result.includes(path)) result.push(path);
  }
  return result.length > 0 ? result : undefined;
}

/**
 * Bounds client supplied pagination: skip is a non-negative integer, limit defaults to
 * the default page size and never exceeds the maximum.
 */
export function clampPagination(
  skip: unknown,
  limit: unknown,
  defaultLimit = DEFAULT_PAGE_SIZE,
  maxLimit = MAX_PAGE_SIZE,
): { skip: number; limit: number } {
  const parsedSkip = Math.floor(Number(skip));
  const parsedLimit = Math.floor(Number(limit));
  return {
    skip: Number.isFinite(parsedSkip) && parsedSkip > 0 ? parsedSkip : 0,
    limit:
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(parsedLimit, maxLimit)
        : defaultLimit,
  };
}

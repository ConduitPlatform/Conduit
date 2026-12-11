import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';

export const ROOM_POPULATE_ALLOW_LIST = ['participants', 'creator'];
export const MESSAGE_POPULATE_ALLOW_LIST = ['senderUser', 'readBy', 'room'];

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;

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

export function clampPagination(
  skip: unknown,
  limit: unknown,
): { skip: number; limit: number } {
  const parsedSkip = Math.floor(Number(skip));
  const parsedLimit = Math.floor(Number(limit));
  return {
    skip: Number.isFinite(parsedSkip) && parsedSkip > 0 ? parsedSkip : 0,
    limit:
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(parsedLimit, MAX_PAGE_SIZE)
        : DEFAULT_PAGE_SIZE,
  };
}

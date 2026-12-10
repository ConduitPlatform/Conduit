import { ConfigController } from '@conduitplatform/module-tools';

export const DEFAULT_PAGE_SIZE = 25;
export const DEFAULT_MAX_PAGE_SIZE = 100;

export interface PageOptions {
  defaultLimit?: number;
  maxLimit?: number;
}

function toInteger(value: unknown): number {
  if (typeof value === 'number') return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '') return Number.parseInt(value, 10);
  return NaN;
}

/**
 * Normalizes client-supplied pagination values.
 * A non-positive or non-numeric limit falls back to the default, a limit above the
 * maximum is reduced to it, and a negative or non-numeric skip becomes 0.
 */
export function clampPage(
  skip: unknown,
  limit: unknown,
  options: PageOptions = {},
): { skip: number; limit: number } {
  const maxLimit = options.maxLimit ?? DEFAULT_MAX_PAGE_SIZE;
  const defaultLimit = Math.min(options.defaultLimit ?? DEFAULT_PAGE_SIZE, maxLimit);
  const parsedSkip = toInteger(skip);
  const parsedLimit = toInteger(limit);
  return {
    skip: Number.isFinite(parsedSkip) && parsedSkip > 0 ? parsedSkip : 0,
    limit:
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(parsedLimit, maxLimit)
        : defaultLimit,
  };
}

/** Maximum client-facing page size from module config (`cms.maxPageSize`). */
export function getMaxPageSize(): number {
  try {
    const configured = (
      ConfigController.getInstance().config as
        { cms?: { maxPageSize?: number } } | undefined
    )?.cms?.maxPageSize;
    if (typeof configured === 'number' && Number.isFinite(configured) && configured > 0) {
      return Math.floor(configured);
    }
  } catch {
    // config not initialized
  }
  return DEFAULT_MAX_PAGE_SIZE;
}

/** Clamp using the configured maximum page size. */
export function clampClientPage(skip: unknown, limit: unknown) {
  return clampPage(skip, limit, {
    defaultLimit: DEFAULT_PAGE_SIZE,
    maxLimit: getMaxPageSize(),
  });
}

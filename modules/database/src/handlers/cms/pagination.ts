import { ConfigController } from '@conduitplatform/module-tools';

const DEFAULT_PAGE_SIZE = 25;
const DEFAULT_MAX_PAGE_SIZE = 100;

function toInteger(value: unknown): number {
  if (typeof value === 'number') return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '') return Number.parseInt(value, 10);
  return NaN;
}

export function clampClientPage(
  skip: unknown,
  limit: unknown,
): { skip: number; limit: number } {
  // config stored before `cms` existed has no such section: fall back to the default
  const configured = ConfigController.getInstance().config.cms?.maxPageSize;
  const maxLimit = configured > 0 ? Math.floor(configured) : DEFAULT_MAX_PAGE_SIZE;
  const parsedSkip = toInteger(skip);
  const parsedLimit = toInteger(limit);
  return {
    skip: Number.isFinite(parsedSkip) && parsedSkip > 0 ? parsedSkip : 0,
    limit:
      Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(parsedLimit, maxLimit)
        : Math.min(DEFAULT_PAGE_SIZE, maxLimit),
  };
}

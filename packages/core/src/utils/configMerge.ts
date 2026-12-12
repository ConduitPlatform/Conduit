import { isDeepStrictEqual } from 'node:util';
import { merge } from 'lodash-es';

/**
 * What a module's live config becomes next to the stored one (stored values win, the
 * module only contributes keys the stored config lacks), and whether that differs from
 * what is stored. Modules replay `configure` after every core rollout: an unchanged
 * result must not be written, or every replay bumps the version and hits the database.
 */
export function mergeWithStoredConfig(
  moduleConfig: unknown,
  stored: unknown,
): { merged: any; changed: boolean } {
  const merged = merge({}, moduleConfig, stored);
  return { merged, changed: !isDeepStrictEqual(merged, stored) };
}

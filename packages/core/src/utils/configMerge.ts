import { isDeepStrictEqual } from 'node:util';
import { isArray, mergeWith } from 'lodash-es';

/**
 * What a module's live config becomes next to the stored one (stored values win, the
 * module only contributes keys the stored config lacks), and whether that differs from
 * what is stored. Modules replay `configure` after every core rollout: an unchanged
 * result must not be written, or every replay bumps the version and hits the database.
 *
 * A stored array wins as a whole. lodash merges arrays index by index, which would pad
 * an array an admin shortened with the module's defaults (stored `[9]` over the default
 * `[1, 2, 3]` becoming `[9, 2, 3]`) and count that as a change on every replay.
 */
export function mergeWithStoredConfig(
  moduleConfig: unknown,
  stored: unknown,
): { merged: any; changed: boolean } {
  const merged = mergeWith(
    {},
    moduleConfig,
    stored,
    (_target: unknown, source: unknown) =>
      isArray(source) ? structuredClone(source) : undefined,
  );
  return { merged, changed: !isDeepStrictEqual(merged, stored) };
}

/**
 * Whether `configure` has to register the module's config routes again: a replay with
 * the same schema, the same stored config and routes that were registered before changes
 * nothing for them.
 */
export function needsConfigRouteRegistration(input: {
  override: boolean;
  configChanged: boolean;
  routesRegistered: boolean;
  previousSchema: unknown;
  schema: unknown;
}): boolean {
  return (
    input.override ||
    input.configChanged ||
    !input.routesRegistered ||
    !isDeepStrictEqual(input.previousSchema, input.schema)
  );
}

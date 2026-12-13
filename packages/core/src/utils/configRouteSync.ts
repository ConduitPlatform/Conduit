import { isDeepStrictEqual } from 'node:util';

type StateModule = { name?: unknown; configSchema?: unknown };

/**
 * Config schemas as the shared state holds them (JSON): the live convict schema a
 * module configured with is not deep-equal to its stored copy, so what a core has
 * registered is remembered in this form, and the same form is compared and registered.
 */
export function normalizeConfigSchema(schema: unknown): unknown {
  return JSON.parse(JSON.stringify(schema));
}

/**
 * The modules of the shared state whose config routes this core has to (re)register:
 * a schema it has not registered yet, or a different one. Routes are registered from
 * the configure call of one core only; the other cores learn the schema from the state.
 * Nothing to do (empty list) once they agree, so a periodic call costs nothing.
 */
export function planConfigRouteSync(
  state: unknown,
  registered: ReadonlyMap<string, unknown>,
): { name: string; schema: unknown }[] {
  const modules = (state as { modules?: unknown } | null | undefined)?.modules;
  if (!Array.isArray(modules)) return [];
  const plan: { name: string; schema: unknown }[] = [];
  for (const entry of modules as StateModule[]) {
    if (!entry || typeof entry.name !== 'string' || !entry.name) continue;
    const schema = entry.configSchema;
    if (schema === null || typeof schema !== 'object') continue;
    if (
      registered.has(entry.name) &&
      isDeepStrictEqual(registered.get(entry.name), schema)
    )
      continue;
    plan.push({ name: entry.name, schema });
  }
  return plan;
}

type StoredModule = { name: string; url: string; [key: string]: unknown };
type State = { modules?: StoredModule[]; [key: string]: unknown };

/**
 * Adds or updates a module in the persisted state. The previous entry is looked up by
 * name: a module started on another module's old address must not inherit that
 * module's config schema.
 */
export function upsertModuleInState(
  existingState: State | null | undefined,
  module: { name: string; url: string; [field: string]: unknown },
): State {
  const state = existingState ?? {};
  const modules = Array.isArray(state.modules) ? state.modules : [];
  const previous = modules.find(stored => stored.name === module.name);
  state.modules = [
    ...modules.filter(stored => stored.name !== module.name),
    { ...previous, ...module },
  ];
  return state;
}

export function removeModuleFromState(
  existingState: State | null | undefined,
  name: string,
): State {
  const state = existingState ?? {};
  if (Array.isArray(state.modules)) {
    state.modules = state.modules.filter(stored => stored.name !== name);
  }
  return state;
}

/**
 * Puts a module's config schema into the persisted state. With `onlyIfMissing` (a
 * repair from a snapshot) an entry that already has a schema is left alone: the check
 * is made on the state the lock holds, where another replica may have written a newer
 * schema since the snapshot was taken.
 */
export function upsertModuleSchemaInState(
  existingState: State | null | undefined,
  module: {
    name: string;
    fallbackUrl?: string;
    configSchema: unknown;
    onlyIfMissing?: boolean;
  },
): State {
  const existing = (
    Array.isArray(existingState?.modules) ? existingState!.modules : []
  ).find(stored => stored.name === module.name);
  if (module.onlyIfMissing && existing?.configSchema) return existingState ?? {};
  const url = existing?.url ?? module.fallbackUrl;
  if (!url) {
    throw new Error(`Config-manager: ${module.name} is not registered`);
  }
  return upsertModuleInState(existingState, {
    name: module.name,
    url,
    configSchema: module.configSchema,
  });
}

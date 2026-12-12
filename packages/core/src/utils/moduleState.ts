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

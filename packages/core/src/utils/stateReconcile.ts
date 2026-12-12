export type RegistryEntry = { name: string; address: string; serving: boolean };
export type StoredModuleEntry = { name: string; url: string };

export type SyncAction =
  /** Redis has the module, this core does not: adopt it and let a health check decide. */
  | { type: 'adopt'; name: string; url: string }
  /** Redis names another address and nothing fresher is known here: follow Redis. */
  | { type: 'adopt-address'; name: string; url: string }
  /** Redis lacks a module this core serves: repair Redis from live knowledge. */
  | { type: 'write'; name: string; url: string }
  /**
   * Registered here since the last sync (or serving here) at an address Redis lacks:
   * Redis is stale. `previousUrl` is what this core read; it is only overwritten if
   * that is still what is stored once the lock is held.
   */
  | { type: 'write-address'; name: string; url: string; previousUrl: string };

/**
 * Compares this core's registry with the modules persisted in Redis.
 * - A registration or probe received since the last sync is the fresher fact, so the
 *   registry's address wins over Redis' address. So does the address of a module that is
 *   serving here: it was reached there, whatever Redis says.
 * - A module that only the registry knows is written back only while it serves: another
 *   core may have pruned a dead module, and a stale not-serving entry must not undo that.
 * - Nothing here ever removes anything.
 */
export function reconcileActions(input: {
  registry: RegistryEntry[];
  redis: StoredModuleEntry[];
  recentlyReported: ReadonlySet<string>;
}): SyncAction[] {
  const stored = new Map<string, string>();
  for (const entry of input.redis) {
    if (
      entry &&
      typeof entry.name === 'string' &&
      entry.name !== '' &&
      typeof entry.url === 'string' &&
      entry.url !== ''
    ) {
      stored.set(entry.name, entry.url);
    }
  }
  const actions: SyncAction[] = [];
  const known = new Set<string>();
  for (const module of input.registry) {
    known.add(module.name);
    const url = stored.get(module.name);
    if (url === undefined) {
      if (module.serving) {
        actions.push({ type: 'write', name: module.name, url: module.address });
      }
    } else if (url !== module.address) {
      actions.push(
        input.recentlyReported.has(module.name) || module.serving
          ? {
              type: 'write-address',
              name: module.name,
              url: module.address,
              previousUrl: url,
            }
          : { type: 'adopt-address', name: module.name, url },
      );
    }
  }
  for (const [name, url] of stored) {
    if (!known.has(name)) actions.push({ type: 'adopt', name, url });
  }
  return actions;
}

type State = { modules?: Record<string, unknown>[]; [key: string]: unknown };

/**
 * Applies the Redis writes of a sync to the state read under the state lock. A `write`
 * only adds a module that is still absent (it may have been registered meanwhile); a
 * `write-address` only replaces the url this core read before taking the lock, otherwise
 * another core or registration changed it meanwhile and the next sync decides. Stored
 * fields such as the config schema are kept.
 */
export function applySyncWrites(
  existingState: State | null | undefined,
  actions: SyncAction[],
): State {
  const state = existingState ?? {};
  const modules = Array.isArray(state.modules) ? [...state.modules] : [];
  for (const action of actions) {
    if (action.type !== 'write' && action.type !== 'write-address') continue;
    const index = modules.findIndex(stored => stored?.name === action.name);
    if (index === -1) {
      modules.push({ name: action.name, url: action.url });
    } else if (
      action.type === 'write-address' &&
      modules[index]?.url === action.previousUrl
    ) {
      modules[index] = { ...modules[index], url: action.url };
    }
  }
  state.modules = modules;
  return state;
}

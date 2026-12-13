import type { DeclaredChains } from './middlewarePatch.logic.js';

export interface StateRouteEntry {
  url: string;
  routes: unknown[];
  /** The chains the module declared, by route; absent in entries older than the field. */
  declared?: DeclaredChains;
  /** When the registration was stamped by the replica that received it. */
  registeredAt?: number;
}

export interface RouterState {
  routes?: StateRouteEntry[];
  [key: string]: unknown;
}

/** The persisted state as written by `modifyState`; anything unreadable counts as absent. */
export function parseRouterState(raw: string | null | undefined): RouterState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Urls whose routes this router holds in memory, that its module is still registered
 * for, and that the persisted state lacks. An existing state entry is never a reason to
 * write: a newer registration (possibly through another replica) wins over what this
 * replica remembers.
 */
export function urlsMissingFromState(
  held: Readonly<Record<string, readonly unknown[]>>,
  state: RouterState | null | undefined,
  registeredUrls: ReadonlySet<string>,
): string[] {
  const inState = new Set((state?.routes ?? []).map(entry => entry.url));
  return Object.keys(held).filter(
    url => registeredUrls.has(url) && !inState.has(url) && (held[url]?.length ?? 0) > 0,
  );
}

/**
 * Meant to run inside the state modifier, so the decision is taken against the state
 * that is actually about to be overwritten. Adds missing entries only.
 */
export function addMissingRoutes(
  state: RouterState,
  held: Readonly<Record<string, readonly unknown[]>>,
  registeredUrls: ReadonlySet<string>,
  declaredOf?: (url: string) => DeclaredChains | undefined,
  registeredAt?: (url: string) => number | undefined,
): { state: RouterState; added: string[] } {
  const added = urlsMissingFromState(held, state, registeredUrls);
  if (added.length === 0) return { state, added };
  const routes = Array.isArray(state.routes) ? [...state.routes] : [];
  for (const url of added) {
    const declared = declaredOf?.(url);
    routes.push({
      url,
      routes: [...held[url]],
      ...(declared ? { declared } : {}),
      ...(registeredAt?.(url) !== undefined ? { registeredAt: registeredAt?.(url) } : {}),
    });
  }
  return { state: { ...state, routes }, added };
}

/**
 * Writes the url's routes into the state unless the entry already holds exactly these.
 * Meant for the state modifier: `changed` tells whether anything has to be written and
 * published, so a replay of what is stored stays silent.
 */
export function upsertRouteEntry(
  state: RouterState | null | undefined,
  url: string,
  routes: unknown[],
  same: (a: unknown, b: unknown) => boolean,
  declared?: DeclaredChains,
  registeredAt?: number,
): { state: RouterState; changed: boolean } {
  const base: RouterState = state && typeof state === 'object' ? state : {};
  const entries = Array.isArray(base.routes) ? [...base.routes] : [];
  const index = entries.findIndex(entry => entry.url === url);
  // a different `declared` is a difference too: an entry from before the field is
  // upgraded by the module's next registration, and a replay of the same is silent
  if (
    index !== -1 &&
    same(entries[index].routes, routes) &&
    (declared === undefined || same(entries[index].declared, declared))
  ) {
    return { state: base, changed: false };
  }
  const entry = {
    routes,
    url,
    ...(declared ? { declared } : {}),
    ...(registeredAt !== undefined ? { registeredAt } : {}),
  };
  if (index !== -1) entries[index] = entry;
  else entries.push(entry);
  return { state: { ...base, routes: entries }, changed: true };
}

/**
 * Urls the state has routes for that this replica does not hold, for modules that are
 * still registered. A peer may have missed the bus message that announced them.
 */
export function stateEntriesMissingFromMemory(
  state: RouterState | null | undefined,
  held: Readonly<Record<string, readonly unknown[]>>,
  registeredUrls: ReadonlySet<string>,
): StateRouteEntry[] {
  return (state?.routes ?? []).filter(
    entry =>
      !!entry &&
      typeof entry.url === 'string' &&
      Array.isArray(entry.routes) &&
      entry.routes.length > 0 &&
      registeredUrls.has(entry.url) &&
      held[entry.url] === undefined,
  );
}

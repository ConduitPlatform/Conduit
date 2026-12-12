export interface StateRouteEntry {
  url: string;
  routes: unknown[];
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
): { state: RouterState; added: string[] } {
  const added = urlsMissingFromState(held, state, registeredUrls);
  if (added.length === 0) return { state, added };
  const routes = Array.isArray(state.routes) ? [...state.routes] : [];
  for (const url of added) {
    routes.push({ url, routes: [...held[url]] });
  }
  return { state: { ...state, routes }, added };
}

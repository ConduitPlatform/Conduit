import {
  stateHighWater,
  upsertGenerated,
  type DeclaredChains,
  type EntryToken,
} from './middlewarePatch.logic.js';

export interface StateRouteEntry {
  url: string;
  routes: unknown[];
  /** The chains the module declared, by route; absent in entries older than the field. */
  declared?: DeclaredChains;
  /** Change token, assigned by the state under its lock; absent in older entries. */
  generation?: number;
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
 * that is actually about to be overwritten. Adds missing entries only: the first replica
 * to restore a lost entry wins, and the others take what it wrote.
 */
export function addMissingRoutes(
  state: RouterState,
  held: Readonly<Record<string, readonly unknown[]>>,
  registeredUrls: ReadonlySet<string>,
  declaredOf?: (url: string) => DeclaredChains | undefined,
  floorOf?: (url: string) => EntryToken | undefined,
): { state: RouterState; added: string[]; generations: Record<string, number> } {
  const added = urlsMissingFromState(held, state, registeredUrls);
  const generations: Record<string, number> = {};
  if (added.length === 0) return { state, added, generations };
  let entries: StateRouteEntry[] = Array.isArray(state.routes) ? [...state.routes] : [];
  let high = stateHighWater(state);
  for (const url of added) {
    const declared = declaredOf?.(url);
    const result = upsertGenerated(
      entries,
      { url, routes: [...held[url]], ...(declared ? { declared } : {}) },
      () => false,
      {
        floor: Math.max(
          high,
          typeof floorOf?.(url) === 'number' ? (floorOf!(url) as number) : 0,
        ),
      },
    );
    entries = result.entries;
    if (result.generation !== undefined) {
      generations[url] = result.generation;
      high = Math.max(high, result.generation);
    }
  }
  return {
    state: { ...state, routes: entries, highWater: high || undefined },
    added,
    generations,
  };
}

/**
 * Writes the url's routes into the state unless the entry already holds exactly these.
 * Meant for the state modifier: `changed` tells whether anything has to be written and
 * published, so a replay of what is stored stays silent. A write gives the entry a new
 * change token (see upsertGenerated); `expect` makes it a compare-and-swap, `refused`
 * when the entry has moved on.
 */
export function upsertRouteEntry(
  state: RouterState | null | undefined,
  url: string,
  routes: unknown[],
  same: (a: unknown, b: unknown) => boolean,
  declared?: DeclaredChains,
  expect?: EntryToken,
  floor?: EntryToken,
): { state: RouterState; changed: boolean; generation?: number; refused: boolean } {
  const base: RouterState = state && typeof state === 'object' ? state : {};
  const entries: StateRouteEntry[] = Array.isArray(base.routes) ? base.routes : [];
  const result = upsertGenerated(
    entries,
    { url, routes, ...(declared ? { declared } : {}) },
    same,
    {
      expect,
      floor: Math.max(typeof floor === 'number' ? floor : 0, stateHighWater(base)),
    },
  );
  if (!result.changed) {
    return {
      state: base,
      changed: false,
      generation: result.generation,
      refused: result.refused,
    };
  }
  return {
    state: { ...base, routes: result.entries, highWater: result.generation },
    changed: true,
    generation: result.generation,
    refused: false,
  };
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

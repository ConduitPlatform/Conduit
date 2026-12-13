import { isDeepStrictEqual } from 'node:util';

/** The chains modules declared for their routes, by route key; see middlewarePatch. */
export type DeclaredChains = Record<string, string[]>;

export type PersistedAdminRoutes<T = unknown> = {
  routes: T[];
  url: string;
  moduleName?: string;
  /** Absent in entries written before the field existed. */
  declared?: DeclaredChains;
  /** Numbered by the state under its lock; absent in entries written before the field. */
  generation?: number;
};

/** Entries without the field, or with a damaged one, read as absent. */
export function readDeclaredChains(raw: unknown): DeclaredChains | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const declared: DeclaredChains = {};
  for (const [key, chain] of Object.entries(raw)) {
    if (Array.isArray(chain) && chain.every(name => typeof name === 'string')) {
      declared[key] = [...chain];
    }
  }
  return declared;
}

export type AdminRouteState = {
  [key: string]: unknown;
  routes?: unknown;
};

export function readPersistedAdminRoutes<T = unknown>(
  value: unknown,
): PersistedAdminRoutes<T> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    !Array.isArray(record.routes) ||
    typeof record.url !== 'string' ||
    record.url.length === 0
  ) {
    return undefined;
  }
  const moduleName =
    typeof record.moduleName === 'string' ? record.moduleName : undefined;
  const declared = readDeclaredChains(record.declared);
  // a stamp (`registeredAt`) of the version that used wall clocks is ignored
  const generation =
    typeof record.generation === 'number' &&
    Number.isInteger(record.generation) &&
    record.generation > 0
      ? record.generation
      : undefined;
  return {
    routes: record.routes as T[],
    url: record.url,
    moduleName,
    ...(declared ? { declared } : {}),
    ...(generation !== undefined ? { generation } : {}),
  };
}

/**
 * Routes persisted by a previous core process. The last entry for a url wins,
 * and so does the last entry for a moduleName (older urls are stale):
 * a falsy index used to push a duplicate instead of replacing index 0.
 * Module health is not consulted. Already-running modules do not re-register
 * after core restarts, matching the router's recovery of client routes.
 */
export function adminRoutesFromState<T = unknown>(
  state: unknown,
): PersistedAdminRoutes<T>[] {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return [];
  const routes = (state as AdminRouteState).routes;
  if (!Array.isArray(routes)) return [];
  const byUrl = new Map<string, PersistedAdminRoutes<T>>();
  for (const entry of routes) {
    const parsed = readPersistedAdminRoutes<T>(entry);
    if (!parsed) continue;
    if (parsed.moduleName) {
      // Only the last entry per module survives; earlier urls are stale.
      for (const [url, other] of byUrl) {
        if (other.moduleName === parsed.moduleName && url !== parsed.url) {
          byUrl.delete(url);
        }
      }
    }
    byUrl.set(parsed.url, parsed);
  }
  return [...byUrl.values()];
}

export function adminRouteFromBusMessage<T = unknown>(
  message: string,
):
  | { ok: true; entry: PersistedAdminRoutes<T> | undefined }
  | { ok: false; error: string } {
  let value: unknown;
  try {
    value = JSON.parse(message);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  return { ok: true, entry: readPersistedAdminRoutes<T>(value) };
}

export function upsertAdminRoute<T>(
  state: AdminRouteState | null | undefined,
  entry: PersistedAdminRoutes<T>,
): AdminRouteState {
  const next: AdminRouteState = state && typeof state === 'object' ? { ...state } : {};
  let existing = Array.isArray(next.routes) ? [...next.routes] : [];
  if (entry.moduleName) {
    // The module moved: drop its entries for any other url.
    existing = existing.filter(value => {
      const v = value as { url?: unknown; moduleName?: unknown } | null;
      return !(
        !!v &&
        typeof v === 'object' &&
        v.moduleName === entry.moduleName &&
        v.url !== entry.url
      );
    });
  }
  const index = existing.findIndex(value => {
    return (
      !!value &&
      typeof value === 'object' &&
      (value as { url?: unknown }).url === entry.url
    );
  });
  const stored: PersistedAdminRoutes<T> = {
    routes: entry.routes,
    url: entry.url,
    moduleName: entry.moduleName,
    ...(entry.declared ? { declared: entry.declared } : {}),
    ...(entry.generation !== undefined ? { generation: entry.generation } : {}),
  };
  if (index === -1) existing.push(stored);
  else existing[index] = stored;
  next.routes = existing;
  // the highest token handed out stays with the state when an older core drops the token
  // from an entry it rewrites (see stateHighWater)
  if (entry.generation !== undefined) {
    const high = (next as { highWater?: unknown }).highWater;
    (next as { highWater?: number }).highWater = Math.max(
      typeof high === 'number' ? high : 0,
      entry.generation,
    );
  }
  return next;
}

/**
 * The persisted routes the periodic sync may add: only entries this core knows nothing
 * about. A url with routes in memory, or a module that already has a url here, is left
 * alone even if Redis disagrees: memory holds what the module registered with this
 * core or what the bus delivered, and a stale or lost-write Redis must never replace,
 * move or remove it.
 */
export function adminRoutesToAdd<T = unknown>(
  state: unknown,
  memory: { hasUrl(url: string): boolean; hasModule(moduleName: string): boolean },
): PersistedAdminRoutes<T>[] {
  return adminRoutesFromState<T>(state).filter(
    entry =>
      !memory.hasUrl(entry.url) &&
      !(entry.moduleName !== undefined && memory.hasModule(entry.moduleName)),
  );
}

/**
 * Route lists compare equal when they serialize to the same data: one side may come
 * from a gRPC message and the other from JSON (the bus, Redis), which differ in
 * `undefined` members only.
 */
export function sameAdminRoutes(a: unknown, b: unknown): boolean {
  try {
    return isDeepStrictEqual(
      JSON.parse(JSON.stringify(a ?? null)),
      JSON.parse(JSON.stringify(b ?? null)),
    );
  } catch {
    return false;
  }
}

/** Whether `state.routes` already holds exactly these routes for the url. */
export function isAdminRouteStored<T>(
  state: unknown,
  entry: PersistedAdminRoutes<T>,
): boolean {
  const stored = adminRoutesFromState<T>(state).find(value => value.url === entry.url);
  return (
    !!stored &&
    (entry.moduleName === undefined || stored.moduleName === entry.moduleName) &&
    sameAdminRoutes(stored.routes, entry.routes) &&
    // a different `declared` is a difference too; a replay of the same stays silent
    (entry.declared === undefined || sameAdminRoutes(stored.declared, entry.declared))
  );
}

function hasStoredEntry(
  stored: PersistedAdminRoutes[],
  entry: { url: string; moduleName?: string },
) {
  return stored.some(
    value =>
      value.url === entry.url ||
      (entry.moduleName !== undefined && value.moduleName === entry.moduleName),
  );
}

/**
 * Anti-entropy of `state.routes` (Redis lost it, or a write was lost in a failover): the
 * routes this core holds in memory for modules that are still registered, and that the
 * stored state has no entry for, neither by url nor by module. An entry that exists is
 * never touched, even if it differs: it may have been written by a newer registration.
 */
export function adminRoutesToRepair<T>(
  state: unknown,
  memory: PersistedAdminRoutes<T>[],
  moduleRegistered: (moduleName: string) => boolean,
): PersistedAdminRoutes<T>[] {
  const stored = adminRoutesFromState(state);
  return memory.filter(
    entry =>
      entry.moduleName !== undefined &&
      moduleRegistered(entry.moduleName) &&
      !hasStoredEntry(stored, entry),
  );
}

/**
 * The write of the repair, run on the state read under the lock: repeats the check of
 * `adminRoutesToRepair` against that fresh state, so an entry another core (or a module
 * registering) wrote since the plan was made is kept.
 */
export function addMissingAdminRoutes<T>(
  state: AdminRouteState | null | undefined,
  entries: PersistedAdminRoutes<T>[],
  // the change token the state gives an entry written now: the one every write gets
  generate: (
    stored: PersistedAdminRoutes<T>[],
    entry: PersistedAdminRoutes<T>,
    state: AdminRouteState,
  ) => number | undefined = () => undefined,
): { state: AdminRouteState; added: PersistedAdminRoutes<T>[] } {
  let next: AdminRouteState = state && typeof state === 'object' ? state : {};
  const added: PersistedAdminRoutes<T>[] = [];
  for (const entry of entries) {
    const stored = adminRoutesFromState<T>(next);
    if (hasStoredEntry(stored, entry)) continue;
    const generation = generate(stored, entry, next);
    const written = generation === undefined ? entry : { ...entry, generation };
    next = upsertAdminRoute(next, written);
    added.push(written);
  }
  return { state: next, added };
}

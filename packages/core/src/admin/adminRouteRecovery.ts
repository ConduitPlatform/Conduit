import { isDeepStrictEqual } from 'node:util';

/** The middleware chains modules declared for their routes, by route key. */
export type DeclaredChains = Record<string, string[]>;

export type PersistedAdminRoutes<T = unknown> = {
  routes: T[];
  url: string;
  moduleName?: string;
  /** Absent in older entries. */
  declared?: DeclaredChains;
  /** Increases with every write to the state; absent in older entries. */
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
  // `registeredAt` stamps from older versions are ignored.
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
  // Keep the highest generation in the state, in case an older core rewrites an entry
  // without one (see stateHighWater).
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
 * The persisted routes the state sync may add: only entries this core knows nothing
 * about. A url or module already held is left alone even if Redis disagrees, since a
 * stale Redis must not replace, move or remove what this core registered.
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

/** Compares route lists by their JSON form; gRPC messages and bus or Redis JSON differ only in `undefined` members. */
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
    // Different declared chains count as a difference.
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
 * The routes held in memory for registered modules that the state has no entry for,
 * by url or module, e.g. after Redis lost data. An existing entry is never touched, as
 * it may come from a newer registration.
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
 * Writes the entries from `adminRoutesToRepair` into the state read under the lock,
 * checking again so that an entry written since the plan was made is kept.
 */
export function addMissingAdminRoutes<T>(
  state: AdminRouteState | null | undefined,
  entries: PersistedAdminRoutes<T>[],
  // Returns the generation for an entry written now.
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

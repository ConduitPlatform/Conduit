import { isDeepStrictEqual } from 'node:util';

/** A middleware that an admin or a module patched into a route; the database row. */
export interface StoredMiddleware {
  path: string;
  action: string;
  middleware: string;
  position: number;
}

/** Stored patches by route (`routeKey`), as last read from or written to the database. */
export type StoredPatchIndex = Map<string, StoredMiddleware[]>;

interface RouteLike {
  options?: { path?: string; action?: string; middlewares?: string[] } | null;
}

export function routeKey(action: string, path: string) {
  return `${action} ${path}`;
}

export function indexStoredMiddleware(
  rows: readonly StoredMiddleware[],
): StoredPatchIndex {
  const index: StoredPatchIndex = new Map();
  for (const row of rows) {
    const key = routeKey(row.action, row.path);
    const list = index.get(key);
    if (list) list.push(row);
    else index.set(key, [row]);
  }
  return index;
}

/**
 * The chain with the stored middlewares inserted at their stored positions. Idempotent:
 * a middleware that is already in the chain is left where it is, and a position past
 * the end (the chain is shorter than when the patch was stored) is clamped, so a retry
 * can never add a middleware twice.
 */
export function applyStoredChain(
  chain: readonly string[] | undefined,
  stored: readonly Pick<StoredMiddleware, 'middleware' | 'position'>[] | undefined,
): string[] {
  const result = [...(chain ?? [])];
  const ordered = [...(stored ?? [])]
    .filter(row => Number.isInteger(row.position) && row.position >= 0)
    .sort((a, b) => a.position - b.position);
  for (const row of ordered) {
    if (result.includes(row.middleware)) continue;
    result.splice(Math.min(row.position, result.length), 0, row.middleware);
  }
  return result;
}

/**
 * The stored rows of a route after a patch to `middlewares` was persisted, mirroring
 * what the persisting code did to the database.
 */
export function storedAfterPatch(
  current: readonly StoredMiddleware[] | undefined,
  path: string,
  action: string,
  middlewares: readonly string[],
  injected: readonly string[],
  removed: readonly string[],
): StoredMiddleware[] {
  const kept = (current ?? [])
    .filter(row => !removed.includes(row.middleware))
    .map(row => ({ ...row, position: middlewares.indexOf(row.middleware) }));
  const added = injected.map(middleware => ({
    path,
    action,
    middleware,
    position: middlewares.indexOf(middleware),
  }));
  return [...kept, ...added];
}

export interface PatchFilter {
  /** Whether a middleware of that name is registered right now. */
  isRegistered?: (name: string) => boolean;
  /** A stored middleware was left out because it is not registered. */
  onSkipped?: (name: string) => void;
}

/**
 * Route definitions with the stored patches applied. Routes without a patch are
 * returned as they are; a patched one is a copy (the input is never mutated).
 */
export function withStoredPatch<T extends RouteLike>(
  routes: readonly T[],
  index: StoredPatchIndex,
  filter?: PatchFilter,
): T[] {
  return routes.map(route => {
    const options = route.options;
    if (!options?.path || !options.action) return route;
    let stored = index.get(routeKey(options.action, options.path));
    // A middleware nobody provides (its module is not registered) would make the route
    // answer 500 until it is: it is left to the apply run, which retries on NOT_FOUND.
    // Left out here the same way on every replay, so that the comparison stays stable.
    if (stored && filter?.isRegistered) {
      const usable = stored.filter(row => {
        if (filter.isRegistered!(row.middleware)) return true;
        filter.onSkipped?.(row.middleware);
        return false;
      });
      stored = usable;
    }
    if (!stored || stored.length === 0) return route;
    const middlewares = applyStoredChain(options.middlewares, stored);
    if (isDeepStrictEqual(middlewares, options.middlewares ?? [])) return route;
    return { ...route, options: { ...options, middlewares } };
  });
}

/**
 * Route lists compare equal when they serialize to the same data: one side may come
 * from a gRPC message and the other from JSON (the bus, Redis).
 */
export function sameRoutes(a: unknown, b: unknown): boolean {
  try {
    return isDeepStrictEqual(
      JSON.parse(JSON.stringify(a ?? null)),
      JSON.parse(JSON.stringify(b ?? null)),
    );
  } catch {
    return false;
  }
}

export interface RegistrationPlan<T> {
  /** What to serve, publish and store: the incoming definitions with the patches applied. */
  routes: T[];
  /** False when this is a replay of what is already served: nothing to rebuild or write. */
  changed: boolean;
  /** The patches could not be applied here (not loaded yet): an apply run has to follow. */
  needsApply: boolean;
}

/**
 * Decides what a (re)registration of a url's routes does. The stored patches are applied
 * to the incoming definitions first, so a replay of the original definitions over a
 * patched route equals what is held, and a changed definition is served patched from
 * the start. Without the stored patches (not loaded yet) nothing can be said about
 * equality: the routes are taken as they come and an apply run must follow.
 */
export function planRegistration<T extends RouteLike>(
  held: readonly T[] | undefined,
  incoming: readonly T[],
  index: StoredPatchIndex | null,
  filter?: PatchFilter,
): RegistrationPlan<T> {
  if (!index) {
    return { routes: [...incoming], changed: true, needsApply: true };
  }
  let skipped = false;
  const routes = withStoredPatch(incoming, index, {
    isRegistered: filter?.isRegistered,
    onSkipped: name => {
      skipped = true;
      filter?.onSkipped?.(name);
    },
  });
  return {
    routes,
    changed: held === undefined || !sameRoutes(held, routes),
    // a left-out middleware is for the apply run to add once it is registered
    needsApply: skipped,
  };
}

/**
 * Routes delivered by the bus or read from the state are taken as the sender wrote them:
 * it is authoritative for what it publishes (a current sender applied the stored patch
 * before publishing, and may have removed or reordered middleware that this replica's
 * copy of the stored rows still lists). Nothing is applied here; a refresh of the copy
 * and an apply run follow shortly after, which also patches routes of an older sender.
 */
export function planTrustedRegistration<T extends RouteLike>(
  held: readonly T[] | undefined,
  incoming: readonly T[],
): RegistrationPlan<T> {
  return {
    routes: [...incoming],
    changed: held === undefined || !sameRoutes(held, incoming),
    needsApply: true,
  };
}

function rowsSignature(rows: readonly StoredMiddleware[] | undefined) {
  return (rows ?? [])
    .map(row => `${row.position}:${row.middleware}`)
    .sort()
    .join('|');
}

/** Whether two copies of a route's stored rows hold the same middlewares and positions. */
export function sameStoredRows(
  a: readonly StoredMiddleware[] | undefined,
  b: readonly StoredMiddleware[] | undefined,
) {
  return rowsSignature(a) === rowsSignature(b);
}

/** Names of stored middlewares that are not registered (yet): the ones a reapply leaves out. */
export function unregisteredStored(
  rows: readonly Pick<StoredMiddleware, 'middleware'>[] | undefined,
  isRegistered: (name: string) => boolean,
): string[] {
  return (rows ?? []).map(row => row.middleware).filter(name => !isRegistered(name));
}

/**
 * Route keys whose stored rows differ between two copies: added, changed or removed.
 * Without a previous copy (first load) nothing is reported; the apply run covers that.
 */
export function changedStoredKeys(
  previous: StoredPatchIndex | null,
  next: StoredPatchIndex,
): string[] {
  if (!previous) return [];
  const keys = new Set([...previous.keys(), ...next.keys()]);
  return [...keys].filter(key => !sameStoredRows(previous.get(key), next.get(key)));
}

/**
 * The chain a route must serve after its stored rows went from `previous` to `next`,
 * or null when it already does. The registered chain is the current one without the
 * previously stored middlewares (they are what the patch put there), so a removed or
 * changed row is reverted and an unchanged one is not applied twice. Stored
 * middlewares that are not registered are left out, as on registration.
 */
export function reappliedChain(
  current: readonly string[] | undefined,
  previous: readonly StoredMiddleware[] | undefined,
  next: readonly StoredMiddleware[] | undefined,
  isRegistered?: (name: string) => boolean,
): string[] | null {
  // A row that is still stored but not registered here was left out, so a same-named
  // middleware in the chain is not what that row put there (the module's own): it is
  // kept. A row that is gone is subtracted whether registered or not, so that
  // a middleware whose module went away is cleaned off the route.
  const stillStored = new Set((next ?? []).map(row => row.middleware));
  const patched = new Set(
    (previous ?? [])
      .filter(
        row =>
          !isRegistered ||
          isRegistered(row.middleware) ||
          !stillStored.has(row.middleware),
      )
      .map(row => row.middleware),
  );
  const base = (current ?? []).filter(name => !patched.has(name));
  const usable = (next ?? []).filter(
    row => !isRegistered || isRegistered(row.middleware),
  );
  const chain = applyStoredChain(base, usable);
  return isDeepStrictEqual(chain, current ?? []) ? null : chain;
}

/** What the middleware-patched bus event carries: the route, never the chain. */
export interface MiddlewarePatchedEvent {
  path: string;
  action: string;
}

export function parseMiddlewarePatchedEvent(
  message: string,
): MiddlewarePatchedEvent | null {
  try {
    const parsed = JSON.parse(message);
    if (typeof parsed?.path === 'string' && typeof parsed?.action === 'string') {
      return { path: parsed.path, action: parsed.action };
    }
  } catch {
    // dropped by the caller
  }
  return null;
}

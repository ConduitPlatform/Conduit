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

/**
 * Route definitions with the stored patches applied. Routes without a patch are
 * returned as they are; a patched one is a copy (the input is never mutated).
 */
export function withStoredPatch<T extends RouteLike>(
  routes: readonly T[],
  index: StoredPatchIndex,
): T[] {
  return routes.map(route => {
    const options = route.options;
    if (!options?.path || !options.action) return route;
    const stored = index.get(routeKey(options.action, options.path));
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
): RegistrationPlan<T> {
  if (!index) {
    return { routes: [...incoming], changed: true, needsApply: true };
  }
  const routes = withStoredPatch(incoming, index);
  return {
    routes,
    changed: held === undefined || !sameRoutes(held, routes),
    needsApply: false,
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

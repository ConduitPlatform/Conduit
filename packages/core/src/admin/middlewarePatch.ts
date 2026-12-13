import { isDeepStrictEqual } from 'node:util';

/** A middleware that an admin or a module patched into a route; the database row. */
export interface StoredMiddleware {
  path: string;
  action: string;
  middleware: string;
  position: number;
  /** Url of the module (or the admin API of core/router) that injected it. */
  owner?: string;
}

/**
 * The effect of a patch that injected nothing a row could carry: base middlewares it
 * removed and the order it left the chain in. One record per route, absent when the
 * patched chain is what the rows alone produce.
 */
export interface StoredChain {
  path: string;
  action: string;
  /** The registered chain when the patch was stored: where removed names used to sit. */
  base: string[];
  /** Base middlewares the patch removed. */
  removed: string[];
  /** The whole resulting chain, injected middlewares included. */
  order: string[];
  _id?: string;
  updatedAt?: Date | string;
}

export type StoredChainIndex = Map<string, StoredChain>;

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
  owner?: string,
): StoredMiddleware[] {
  const kept = (current ?? [])
    .filter(row => !removed.includes(row.middleware))
    .map(row => ({ ...row, position: middlewares.indexOf(row.middleware) }));
  const added = injected.map(middleware => ({
    path,
    action,
    middleware,
    position: middlewares.indexOf(middleware),
    ...(owner === undefined ? {} : { owner }),
  }));
  return [...kept, ...added];
}

export interface PatchFilter {
  /** Whether a middleware of that name is registered right now. */
  isRegistered?: (name: string) => boolean;
  /** A stored middleware was left out because it is not registered. */
  onSkipped?: (name: string) => void;
  /** Stored removals and orders; none when absent (older data, or not loaded). */
  chains?: StoredChainIndex | null;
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
    const chain = filter?.chains?.get(routeKey(options.action, options.path));
    if ((!stored || stored.length === 0) && !chain) return route;
    const middlewares = effectiveChain(options.middlewares, stored, chain);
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
    chains: filter?.chains,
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
  previousChains?: StoredChainIndex | null,
  nextChains?: StoredChainIndex | null,
): string[] {
  if (!previous) return [];
  const keys = new Set([
    ...previous.keys(),
    ...next.keys(),
    ...(previousChains?.keys() ?? []),
    ...(nextChains?.keys() ?? []),
  ]);
  return [...keys].filter(
    key =>
      !sameStoredRows(previous.get(key), next.get(key)) ||
      !sameStoredChain(previousChains?.get(key), nextChains?.get(key)),
  );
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
  chains?: { previous?: StoredChain; next?: StoredChain },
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
  // removed base middlewares are not in the current chain: they come back from the
  // previous record, so that a reverted removal restores them where they were
  const base = reconstructBase(current, patched, chains?.previous);
  const usable = (next ?? []).filter(
    row => !isRegistered || isRegistered(row.middleware),
  );
  const chain = effectiveChain(base, usable, chains?.next);
  return isDeepStrictEqual(chain, current ?? []) ? null : chain;
}

function unique(names: readonly string[] | undefined): string[] {
  return [...new Set(names ?? [])];
}

/** `name` goes right after the nearest of its predecessors in `reference` that `result` holds. */
function placeAfterAnchor(result: string[], name: string, reference: readonly string[]) {
  for (let i = reference.indexOf(name) - 1; i >= 0; i--) {
    const at = result.indexOf(reference[i]);
    if (at >= 0) {
      result.splice(at + 1, 0, name);
      return;
    }
  }
  result.splice(0, 0, name);
}

/**
 * The chain a route serves for its registered chain `base`, the stored rows and the
 * stored record of removals and order.
 *
 * Without a record this is `applyStoredChain` minus nothing: what was served before
 * records existed. With one, removed names are dropped from the base and the result
 * follows the stored order. A name the order does not know is a base middleware that a
 * later module release added: it is kept, right after the nearest base middleware
 * before it (the front when there is none), so it is neither dropped nor shadowed.
 * A stored row the order does not know (an older replica injected it) is spliced at
 * its stored position. A removed name the module no longer declares is not in the base
 * and is ignored; an ordered name that is not present is skipped.
 */
export function effectiveChain(
  base: readonly string[] | undefined,
  rows: readonly Pick<StoredMiddleware, 'middleware' | 'position'>[] | undefined,
  chain: Pick<StoredChain, 'removed' | 'order'> | undefined,
): string[] {
  const removed = new Set(chain?.removed ?? []);
  const kept = unique(base).filter(name => !removed.has(name));
  if (!chain || !chain.order || chain.order.length === 0) {
    return applyStoredChain(kept, rows);
  }
  const present = new Set([...kept, ...(rows ?? []).map(row => row.middleware)]);
  const result = unique(chain.order).filter(name => present.has(name));
  const placed = new Set(result);
  for (const name of kept) {
    if (placed.has(name)) continue;
    placeAfterAnchor(result, name, kept);
    placed.add(name);
  }
  return applyStoredChain(
    result,
    (rows ?? []).filter(row => !chain.order.includes(row.middleware)),
  );
}

/**
 * The registered chain behind a served one. The middlewares a patch put there are taken
 * out. With a record the module's own order is the record's `base` (a reorder cannot be
 * read off the served chain), without the names it no longer declares (neither served nor
 * removed) and with the ones a later release added, placed after their predecessor.
 */
export function reconstructBase(
  current: readonly string[] | undefined,
  patched: ReadonlySet<string> | readonly string[],
  chain: Pick<StoredChain, 'base' | 'removed'> | undefined,
): string[] {
  const patchedNames = new Set(patched);
  const served = unique(current).filter(name => !patchedNames.has(name));
  if (!chain || !chain.base || chain.base.length === 0) return served;
  const removed = new Set(chain.removed ?? []);
  const result = unique(chain.base).filter(
    name => served.includes(name) || removed.has(name),
  );
  for (const name of served) {
    if (!result.includes(name)) placeAfterAnchor(result, name, served);
  }
  return result;
}

/** Whether two copies of a route's record remove and order the same. */
export function sameStoredChain(
  a: Pick<StoredChain, 'removed' | 'order'> | undefined,
  b: Pick<StoredChain, 'removed' | 'order'> | undefined,
) {
  if (!a || !b) return !a && !b;
  return (
    isDeepStrictEqual([...unique(a.removed)].sort(), [...unique(b.removed)].sort()) &&
    isDeepStrictEqual(a.order ?? [], b.order ?? [])
  );
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(v => typeof v === 'string') : [];
}

/**
 * Records by route. Two records for one route (a concurrent first patch) resolve to the
 * most recently updated one, then to the greater id, the same on every replica.
 */
export function indexStoredChains(records: readonly StoredChain[]): StoredChainIndex {
  const stamp = (record: StoredChain) => {
    const time = record.updatedAt ? new Date(record.updatedAt).getTime() : 0;
    return Number.isFinite(time) ? time : 0;
  };
  const index: StoredChainIndex = new Map();
  for (const record of records) {
    if (typeof record?.path !== 'string' || typeof record?.action !== 'string') continue;
    const normalized: StoredChain = {
      ...record,
      base: stringArray(record.base),
      removed: stringArray(record.removed),
      order: stringArray(record.order),
    };
    const key = routeKey(record.action, record.path);
    const held = index.get(key);
    if (
      !held ||
      stamp(normalized) > stamp(held) ||
      (stamp(normalized) === stamp(held) &&
        String(normalized._id ?? '') > String(held._id ?? ''))
    ) {
      index.set(key, normalized);
    }
  }
  return index;
}

export interface PatchedRoute {
  /** The route's rows after the patch. */
  rows: StoredMiddleware[];
  /** Names that get a new row: injected ones, except a removed base middleware put back. */
  injectedRows: string[];
  /** The record to store, null when the patch left nothing the rows do not carry. */
  chain: StoredChain | null;
}

/**
 * What persisting a patch writes for a route: rows as before, plus the record of the
 * base middlewares it removed and the order it left, or none when the rows alone
 * reproduce the patched chain (a revert to the original deletes the record).
 */
export function patchedRoute(args: {
  path: string;
  action: string;
  /** The chain served before the patch. */
  current: readonly string[];
  /** The chain the patch asked for. */
  patched: readonly string[];
  injected: readonly string[];
  removed: readonly string[];
  rows: readonly StoredMiddleware[] | undefined;
  chain: StoredChain | undefined;
  owner?: string;
}): PatchedRoute {
  const { path, action, current, patched, injected, removed, chain } = args;
  const rows = args.rows ?? [];
  const rowNames = rows.map(row => row.middleware);
  const base = reconstructBase(current, rowNames, chain);
  // a base middleware that was removed and is injected again is a base middleware again
  const injectedRows = injected.filter(name => !(chain?.removed ?? []).includes(name));
  const removedRows = removed.filter(name => rowNames.includes(name));
  const removedBase = unique([
    ...(chain?.removed ?? []),
    ...removed.filter(name => !rowNames.includes(name)),
  ]).filter(name => !patched.includes(name) && base.includes(name));
  const after = storedAfterPatch(
    rows,
    path,
    action,
    patched,
    injectedRows,
    removedRows,
    args.owner,
  );
  const plain = applyStoredChain(base, after);
  const record: StoredChain | null =
    removedBase.length === 0 && isDeepStrictEqual(plain, patched)
      ? null
      : { path, action, base, removed: removedBase, order: [...patched] };
  return { rows: after, injectedRows, chain: record };
}

/**
 * Splits a patch's removals: a middleware the caller itself injected (its row is owned
 * by the caller) may be taken out again by it, whoever registered the middleware.
 * `route` is what the permission check must see: the chain without those names.
 */
export function splitOwnRemovals(
  route: readonly string[] | undefined,
  patch: readonly string[],
  rows: readonly StoredMiddleware[] | undefined,
  caller: string,
): { route: string[]; own: string[] } {
  const own = (route ?? []).filter(
    name =>
      !patch.includes(name) &&
      (rows ?? []).some(row => row.middleware === name && row.owner === caller),
  );
  return { route: (route ?? []).filter(name => !own.includes(name)), own };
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

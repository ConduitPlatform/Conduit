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
    // a row the chain does not hold (its middleware is not registered here) keeps its
    // position: -1 would make every replica ignore it from then on
    .map(row => {
      const position = middlewares.indexOf(row.middleware);
      return { ...row, position: position < 0 ? row.position : position };
    });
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
  /** The chain the module registered, when this replica holds it. */
  declared?: readonly string[],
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
  // a middleware the module declares itself is not what a row put there: with the
  // registered chain known, a deleted row never takes it off the route
  // The current chain may already hold the next rows' middlewares (it came over the bus
  // from the sender): they are no more base than the previous rows' are.
  const usable = (next ?? []).filter(
    row => !isRegistered || isRegistered(row.middleware),
  );
  // The newest record knows the module's order (a release may have changed it since the
  // previous record was made); the names removed before are still the ones to restore.
  const recorded = chains?.next?.base?.length ? chains.next : chains?.previous;
  const hint = recorded
    ? {
        base: recorded.base,
        removed: unique([
          ...(chains?.previous?.removed ?? []),
          ...(chains?.next?.removed ?? []),
        ]),
      }
    : undefined;
  let base = declared
    ? unique(declared)
    : reconstructBase(current, [...patched, ...usable.map(row => row.middleware)], hint);
  // A deleted row whose name the newest record's base declares was the module's all
  // along (it only hid behind the row): it stays on the route.
  if (!declared && chains?.next?.base?.length) {
    const kept = new Set(usable.map(row => row.middleware));
    const nextRemoved = chains.next.removed ?? [];
    for (const row of previous ?? []) {
      const name = row.middleware;
      if (
        !kept.has(name) &&
        !base.includes(name) &&
        chains.next.base.includes(name) &&
        !nextRemoved.includes(name)
      ) {
        placeAfterAnchor(base, name, chains.next.base);
      }
    }
  }
  // a removed name that the next rows put back is placed by its row, not by the record
  if (!declared) {
    const rowNames = usable.map(row => row.middleware);
    const putBack = (chains?.previous?.removed ?? []).filter(name =>
      rowNames.includes(name),
    );
    base = base.filter(name => !putBack.includes(name));
  }
  const chain = effectiveChain(base, usable, chains?.next);
  return isDeepStrictEqual(chain, current ?? []) ? null : chain;
}

function unique(names: readonly string[] | undefined): string[] {
  return [...new Set(names ?? [])];
}

/**
 * A record is keyed by path and action only. When another module registered the path
 * since, its chain shares nothing with the one the record was made for, and the removals
 * and order of that other module must not carry over. An empty chain on either side
 * cannot tell, and then the record does no harm (it removes only names the base holds).
 */
function usableRecord<T extends { base?: string[] }>(
  base: readonly string[],
  record: T | undefined,
): T | undefined {
  if (!record) return undefined;
  const recorded = record.base ?? [];
  if (recorded.length === 0 || base.length === 0) return record;
  return base.some(name => recorded.includes(name)) ? record : undefined;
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
  record: (Pick<StoredChain, 'removed' | 'order'> & { base?: string[] }) | undefined,
): string[] {
  // names the rows put on the route say nothing about whose chain this is
  const rowNames = (rows ?? []).map(row => row.middleware);
  const chain = usableRecord(
    unique(base).filter(name => !rowNames.includes(name)),
    record,
  );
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
  record: Pick<StoredChain, 'base' | 'removed'> | undefined,
  /** The chain the module registered, when known: it is the base, as it is. */
  declared?: readonly string[],
): string[] {
  if (declared) return unique(declared);
  const patchedNames = new Set(patched);
  const served = unique(current).filter(name => !patchedNames.has(name));
  // the record of another module that had this path: not this base's
  const chain =
    served.length === 0 ||
    !record?.base?.length ||
    record.base.some(name => served.includes(name))
      ? record
      : undefined;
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
  /** Names that get a new row: every injected one. */
  injectedRows: string[];
  /** Names whose rows are deleted. */
  deletedRows: string[];
  /** The record to store, null when the patch left nothing the rows do not carry. */
  chain: StoredChain | null;
  /** The registered chain the patch was made against (what a record's `base` holds). */
  base: string[];
}

/**
 * What persisting a patch writes for a route: rows as before, plus the record of the
 * base middlewares it removed and the order it left, or none when the rows alone
 * reproduce the patched chain (a revert to the original deletes the record).
 *
 * An injected name always gets a row, even when it is a removed base middleware put
 * back: the row survives the module no longer declaring it, and costs nothing while
 * it does (`applyStoredChain` skips a present name). The record's `removed` keeps only
 * names the registered chain declares, so a name the module dropped is forgotten here.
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
  /** The chain the module registered, when known (else it is read off `current`). */
  declared?: readonly string[];
}): PatchedRoute {
  const { path, action, current, patched, injected, removed, chain } = args;
  const rows = args.rows ?? [];
  const rowNames = rows.map(row => row.middleware);
  const base = reconstructBase(current, rowNames, chain, args.declared);
  const removedRows = removed.filter(name => rowNames.includes(name));
  const kept = rowNames.filter(name => !removedRows.includes(name));
  const injectedRows = unique(injected).filter(name => !kept.includes(name));
  const removedBase = unique([
    ...(chain?.removed ?? []),
    ...removed.filter(name => base.includes(name)),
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
  // A record whose base is no longer the module's (a release changed or dropped names)
  // is replaced, not deleted: replicas that cannot see the registered chain read the
  // base off the newest record, and a missing one would read as their removal undone.
  const rebased = !!chain && !isDeepStrictEqual(chain.base, base);
  // The same for a row deleted for a name the module declares: it stays on the route, and
  // the record's base is how replicas that cannot see the registered chain know it.
  const hidden = removedRows.some(name => base.includes(name) && patched.includes(name));
  const record: StoredChain | null =
    removedBase.length === 0 && !rebased && !hidden && isDeepStrictEqual(plain, patched)
      ? null
      : { path, action, base, removed: removedBase, order: [...patched] };
  return {
    rows: after,
    injectedRows,
    deletedRows: unique(removedRows),
    chain: record,
    base,
  };
}

/**
 * Splits a patch's removals: a middleware the caller itself injected (its row is owned
 * by the caller) may be taken out again by it, whoever registered the middleware, unless
 * the registered chain (`base`) declares it too: then it is the module's, the removal
 * stays an ordinary one and is checked against the middleware's owner.
 * `route` is what the permission check must see: the chain without those names.
 */
export function splitOwnRemovals(
  route: readonly string[] | undefined,
  patch: readonly string[],
  rows: readonly StoredMiddleware[] | undefined,
  caller: string,
  base: readonly string[] = [],
): { route: string[]; own: string[] } {
  const own = (route ?? []).filter(
    name =>
      !patch.includes(name) &&
      !base.includes(name) &&
      (rows ?? []).some(row => row.middleware === name && row.owner === caller),
  );
  return { route: (route ?? []).filter(name => !own.includes(name)), own };
}

export interface MiddlewarePatchPlan extends PatchedRoute {
  /** The chain served once the patch is stored: the one asked for, plus `kept`. */
  patched: string[];
  /** Names left out of the request that stay: the caller's row went, the module's stays. */
  kept: string[];
  /** The chain the patch was measured against: what the stored data serves right now. */
  current: string[];
  injected: string[];
  /** Everything taken off the route: others' (permission-checked) and the caller's own. */
  removed: string[];
}

/**
 * Decides a patch from the rows and the record as they are stored (read inside the
 * transaction that writes them), not from a replica's copy that a lost bus message or a
 * concurrent patch may have left behind. When the stored data serves another chain than
 * `served`, the patch is measured against what is stored: removals it implies are
 * permission-checked and fail closed. `check` is the permission check of the patch
 * (it throws when denied); nothing is written before it returned.
 */
export function planMiddlewarePatch(args: {
  path: string;
  action: string;
  patch: readonly string[];
  caller: string;
  /** The chain this replica serves. */
  served: readonly string[];
  /** The copy of rows and record that `served` was built from. */
  held: { rows?: readonly StoredMiddleware[]; record?: StoredChain };
  /** The rows and record as stored now. */
  stored: { rows: readonly StoredMiddleware[]; record?: StoredChain };
  /** The chain the module registered, when this replica holds it. */
  declared?: readonly string[];
  isRegistered?: (name: string) => boolean;
  check: (route: string[], patch: string[], caller: string) => [string[], string[]];
}): MiddlewarePatchPlan {
  const { path, action, served, stored, held, caller } = args;
  const patch = [...args.patch];
  const usable = (rows: readonly StoredMiddleware[] | undefined) =>
    (rows ?? []).filter(row => !args.isRegistered || args.isRegistered(row.middleware));
  const base = reconstructBase(
    served,
    (held.rows ?? []).map(row => row.middleware),
    held.record,
    args.declared,
  );
  const fromStored = effectiveChain(base, usable(stored.rows), stored.record);
  // With the registered chain known the stored data alone decide what the route serves:
  // `served` may be stale (a state entry written before a release, a registration taken
  // as sent) and must not stand in for it. Without it the copy is all there is to go by,
  // and when it agrees with the database the served chain stands as it is.
  const fromHeld = effectiveChain(base, usable(held.rows), held.record);
  const current =
    args.declared || !isDeepStrictEqual(fromHeld, fromStored) ? fromStored : [...served];
  // Without the registered chain a row hides whether the module declares the name too:
  // the name is kept (only the row goes), and gone at the module's next registration if
  // it does not declare it. Failing closed beats stripping a declared middleware.
  const unknownBase = args.declared === undefined;
  // A caller's own injection of a name the module declares too: leaving it out of the
  // chain undoes the injection (its row goes) and the name stays where the module put
  // it, unless the caller may take the module's occurrence off the route as well.
  const mayRemove = (name: string) => {
    try {
      args.check([name], [], caller);
      return true;
    } catch {
      return false;
    }
  };
  const kept = current.filter(
    name =>
      !patch.includes(name) &&
      (unknownBase || base.includes(name)) &&
      stored.rows.some(row => row.middleware === name && row.owner === caller) &&
      !mayRemove(name),
  );
  const split = splitOwnRemovals(
    current,
    patch,
    stored.rows,
    caller,
    unknownBase ? unique([...base, ...kept]) : base,
  );
  const patched = [...patch];
  for (const name of kept) placeAfterAnchor(patched, name, current);
  const [injected, removedOthers] = args.check(
    split.route.filter(name => !kept.includes(name)),
    patch,
    caller,
  );
  const removed = [...removedOthers, ...split.own];
  // The names kept, and those the caller may take off, for want of knowing are the
  // record's base from here on: a removal the module's declaration would undo on its next
  // registration is recorded as one (harmless when the module does not declare the name).
  // and so are the names an earlier record removed, which this replica cannot check
  // against the module's chain: they stay removed until a replica that can prunes them
  const patchBase = unknownBase
    ? unique([
        ...base,
        ...kept,
        ...split.own,
        ...removedOthers,
        ...(stored.record?.removed ?? []),
      ])
    : base;
  const planned = patchedRoute({
    path,
    action,
    current,
    patched,
    injected,
    // the kept names' rows are deleted; the names are in `patched`, so they are no removal
    removed: [...removed, ...kept],
    rows: stored.rows,
    chain: stored.record,
    owner: caller,
    // the base the decision above used, so that deciding and writing agree
    declared: patchBase,
  });
  return { ...planned, patched, kept, current, injected, removed };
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

/** One database write of a stored patch. */
export type PatchWrite =
  | { op: 'createRow'; middleware: string; position: number; owner?: string }
  | { op: 'moveRow'; id: string; position: number }
  /** Creates the route's record, or replaces the one it has (the first when there are several). */
  | { op: 'setRecord'; data: Pick<StoredChain, 'base' | 'removed' | 'order'> }
  /** Deletes every record of the route (the ones that exist and the one a write made). */
  | { op: 'clearRecord' }
  /** Deletes a duplicate record. */
  | { op: 'deleteRecord'; id: string }
  | { op: 'deleteRow'; id: string };

/**
 * The writes of a planned patch, in the order that is safe to stop in. On a database
 * without transactions (standalone MongoDB) a failure leaves the earlier writes behind,
 * and the next refresh serves them although the caller was told the patch failed. So
 * whatever can only add enforcement comes first, whatever takes it away last:
 *   0. when rows are inserted before existing ones or moved: the record with the new
 *      order and the OLD removals. Rows hold absolute positions, so half of a reordering
 *      would otherwise serve the middlewares in an order neither chain has (a security
 *      middleware behind the one that relies on it); a record's order wins over positions
 *   1. rows for injected middlewares (adds)
 *   2. new positions of kept rows (order only)
 *   3. the record: replaced with the new removals and order, or deleted when the rows
 *      alone reproduce the chain (a deleted record restores removed names: adds)
 *   4. deleted rows (takes away; a row the new record's order does not list is still
 *      served at its stored position, so step 3 never drops it by itself)
 *   5. duplicate records
 * Every prefix of these writes serves at least the middlewares the old chain and the
 * patch have in common, in the order of the old chain or of the new one.
 */
export function patchWrites(
  plan: Pick<
    MiddlewarePatchPlan,
    'patched' | 'injectedRows' | 'deletedRows' | 'chain' | 'base'
  >,
  rowDocs: readonly { _id: string; middleware: string; position: number }[],
  recordDocs: readonly { _id: string; removed?: string[] }[],
  owner?: string,
): PatchWrite[] {
  const writes: PatchWrite[] = [];
  const surviving = rowDocs.filter(doc => !plan.deletedRows.includes(doc.middleware));
  const moves: PatchWrite[] = [];
  for (const doc of surviving) {
    const position = plan.patched.indexOf(doc.middleware);
    if (position >= 0 && position !== doc.position) {
      moves.push({ op: 'moveRow', id: doc._id, position });
    }
  }
  const [first, ...duplicates] = recordDocs;
  const data = plan.chain
    ? { base: plan.chain.base, removed: plan.chain.removed, order: plan.chain.order }
    : undefined;
  let written: typeof data;
  if (
    moves.length > 0 ||
    (plan.injectedRows.length > 0 && surviving.length > 0) ||
    // the record is what orders the chain now: giving it up while rows still go would
    // let their stale positions order it for the moment in between
    (!data && recordDocs.length > 0 && plan.deletedRows.length > 0)
  ) {
    written = {
      base: plan.base,
      removed: first?.removed ?? [],
      order: [...plan.patched],
    };
    writes.push({ op: 'setRecord', data: written });
  }
  for (const middleware of plan.injectedRows) {
    writes.push({
      op: 'createRow',
      middleware,
      position: plan.patched.indexOf(middleware),
      ...(owner === undefined ? {} : { owner }),
    });
  }
  writes.push(...moves);
  const deletes: PatchWrite[] = rowDocs
    .filter(doc => plan.deletedRows.includes(doc.middleware))
    .map(doc => ({ op: 'deleteRow', id: doc._id }));
  const finalRecord: PatchWrite[] = [];
  if (data) {
    // not again when the first write was already it
    if (!isDeepStrictEqual(data, written)) finalRecord.push({ op: 'setRecord', data });
  } else if (recordDocs.length > 0 || written) {
    finalRecord.push({ op: 'clearRecord' });
  }
  // Rows that go are deleted before the record that makes the rows' positions count
  // again is given up: their positions were laid out for the chain without them.
  // Otherwise the record goes first, so that nothing takes away before it is safe.
  writes.push(...(written ? [...deletes, ...finalRecord] : [...finalRecord, ...deletes]));
  if (data) {
    for (const doc of duplicates) writes.push({ op: 'deleteRecord', id: doc._id });
  }
  return writes;
}

/**
 * The chains modules declared for their routes, by `routeKey`, before any stored patch.
 * Set by the replica that receives a module's registration and carried with the routes
 * on the bus and in the shared state, so that every replica can tell a middleware the
 * module declares from one an admin injected.
 */
export type DeclaredChains = Record<string, string[]>;

export function declaredFromRoutes(routes: readonly RouteLike[]): DeclaredChains {
  const declared: DeclaredChains = {};
  for (const route of routes) {
    const options = route?.options;
    if (!options?.path || !options.action) continue;
    declared[routeKey(options.action, options.path)] = [...(options.middlewares ?? [])];
  }
  return declared;
}

/** Entries written before the field existed, or damaged ones, read as absent. */
export function normalizeDeclared(raw: unknown): DeclaredChains | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const declared: DeclaredChains = {};
  for (const [key, chain] of Object.entries(raw)) {
    if (Array.isArray(chain) && chain.every(name => typeof name === 'string')) {
      declared[key] = [...chain];
    }
  }
  return declared;
}

/**
 * The declared chains a replica has to take over from a shared entry: those that differ
 * from what it holds, none when it holds the same (or the entry has none). Memory only:
 * nothing is written, so a settled replica stays silent.
 */
export function declaredToAdopt(
  entry: DeclaredChains | undefined,
  held: (key: string) => readonly string[] | undefined,
): DeclaredChains {
  const adopt: DeclaredChains = {};
  for (const [key, chain] of Object.entries(entry ?? {})) {
    if (!isDeepStrictEqual(held(key), chain)) adopt[key] = chain;
  }
  return adopt;
}

/**
 * The declared chain a replica keeps for a route when an entry that carries none arrives
 * (a sender or a state entry from before the field, a router of the previous release
 * during a rolling update): what it knew stays, unless the incoming chain has a name
 * that neither the known chain nor a stored row explains. That name is a middleware
 * the module added, so it is another release's chain, and the route is back on the
 * legacy fallback (undefined) until the module's own registration says otherwise.
 */
export function keepDeclared(
  previous: readonly string[] | undefined,
  incoming: readonly string[] | undefined,
  storedNames: readonly string[] = [],
): string[] | undefined {
  if (!previous) return undefined;
  const explained = new Set([...previous, ...storedNames]);
  return (incoming ?? []).every(name => explained.has(name)) ? [...previous] : undefined;
}

/**
 * Which of two registrations of a url is the newer, by the generation the shared state
 * numbered them with (see upsertGenerated): the shared entry's (`shared`), the one held
 * (`local`), or neither (`same`: equal generations, or one of them unknown). A missing
 * generation is an unstamped registration (a replica or an entry from before the
 * field, or one whose state write is still pending): nothing says it is older or
 * newer, so it is taken as sent, as before generations existed.
 */
export function newerRegistration(
  local: number | undefined,
  shared: number | undefined,
): 'local' | 'shared' | 'same' {
  if (local === undefined || shared === undefined || local === shared) return 'same';
  return shared > local ? 'shared' : 'local';
}

/** Generations are small positive integers; anything else reads as unstamped. */
export function readGeneration(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

export interface GeneratedEntry {
  url: string;
  routes: unknown[];
  declared?: DeclaredChains;
  /** Numbered under the state lock; absent in entries written by an older version. */
  generation?: number;
}

export interface GeneratedUpsert<E> {
  entries: E[];
  /** The state has to be written (and the other replicas told). */
  changed: boolean;
  /** The generation the entry has after the write, or the one it already had. */
  generation?: number;
  /** A rewrite was refused: the entry is newer than the registration it would undo. */
  refused: boolean;
}

/**
 * Writes a registration into the entries of the shared state, numbering it. Meant for
 * the state modifier, so the number is assigned under the lock: the registration that
 * reaches the lock last is the newest, whatever its replica's clock says (a module
 * registers again on reconnect, so its latest registration is the source of truth).
 *  - the same content as stored changes nothing, the stored generation is returned
 *  - otherwise the generation is the stored one plus one
 *  - a rewrite (anti-entropy, not a fresh registration) says which generation it holds
 *    (`rewriteOf`): it never overwrites an entry that is newer than that, and it never
 *    numbers the entry below what the replica holds, so a state that went back (a lost
 *    write, a restored snapshot) cannot make newer registrations look older
 */
export function upsertGenerated<E extends GeneratedEntry>(
  entries: readonly E[],
  next: Omit<E, 'generation'>,
  same: (a: unknown, b: unknown) => boolean,
  options: { rewriteOf?: number; match?: (entry: E) => boolean } = {},
): GeneratedUpsert<E> {
  const list = [...entries];
  const index = list.findIndex(
    options.match ?? (entry => !!entry && entry.url === next.url),
  );
  const existing = index === -1 ? undefined : list[index];
  const stored = readGeneration(existing?.generation);
  if (
    options.rewriteOf !== undefined &&
    stored !== undefined &&
    stored > options.rewriteOf
  ) {
    return { entries: list, changed: false, generation: stored, refused: true };
  }
  const sameContent =
    !!existing &&
    same(existing.routes, next.routes) &&
    (next.declared === undefined || same(existing.declared, next.declared));
  const floor = options.rewriteOf ?? 0;
  if (sameContent && (options.rewriteOf === undefined || (stored ?? 0) >= floor)) {
    return { entries: list, changed: false, generation: stored, refused: false };
  }
  const generation = Math.max((stored ?? 0) + 1, floor);
  const entry = { ...next, generation } as unknown as E;
  if (index === -1) list.push(entry);
  else list[index] = entry;
  return { entries: list, changed: true, generation, refused: false };
}

/** Routes without their middleware chains: what a registration says apart from patches. */
export function routesWithoutMiddlewares(routes: readonly unknown[]): unknown[] {
  return routes.map(route => {
    const r = route as { options?: Record<string, unknown> } | null;
    if (!r || typeof r !== 'object' || !r.options) return route;
    const { middlewares: _omitted, ...options } = r.options;
    void _omitted;
    return { ...r, options };
  });
}

export interface StateChain {
  path: string;
  action: string;
  chain: string[];
}

/**
 * The routes of shared entries whose chain is not the one `expectedFor` says (a pure
 * function of the declared chain and the stored patches, so every replica agrees).
 * `expectedFor` answers per entry and is where a replica says whether it holds exactly
 * that registration: an entry it returns nothing for (no declared chain in it, another
 * generation, another content) is not touched.
 */
export function staleStateChains(
  entries: readonly { url?: string; routes?: readonly unknown[] }[],
  expectedFor: (entry: {
    url?: string;
    routes?: readonly unknown[];
  }) => ((key: string) => readonly string[] | undefined) | undefined,
): StateChain[] {
  const stale: StateChain[] = [];
  for (const entry of entries) {
    const expected = expectedFor(entry);
    if (!expected) continue;
    for (const route of entry?.routes ?? []) {
      const options = (route as RouteLike)?.options;
      if (!options?.path || !options.action) continue;
      const chain = expected(routeKey(options.action, options.path));
      if (chain && !isDeepStrictEqual(options.middlewares ?? [], chain)) {
        stale.push({ path: options.path, action: options.action, chain: [...chain] });
      }
    }
  }
  return stale;
}

/**
 * Writes the chains into one url's route entry, only where they still differ (the
 * state is read under the lock, so one that was repaired meanwhile is not written
 * again). Other entries are left alone.
 */
export function applyStateChains<S extends { routes?: unknown }>(
  state: S,
  url: string,
  chains: readonly StateChain[],
): { state: S; changed: number } {
  if (!Array.isArray(state?.routes)) return { state, changed: 0 };
  let changed = 0;
  const entries = (state.routes as { url?: string; routes?: unknown[] }[]).map(entry => {
    if (entry?.url !== url || !Array.isArray(entry.routes)) return entry;
    let touched = false;
    const routes = entry.routes.map(route => {
      const options = (route as RouteLike)?.options;
      const target = chains.find(
        c => c.path === options?.path && c.action === options?.action,
      );
      if (
        !options ||
        !target ||
        isDeepStrictEqual(options.middlewares ?? [], target.chain)
      ) {
        return route;
      }
      touched = true;
      changed++;
      return { ...(route as object), options: { ...options, middlewares: target.chain } };
    });
    return touched ? { ...entry, routes } : entry;
  });
  return { state: { ...state, routes: entries }, changed };
}

export type ReconcileAction =
  /** nothing to do */
  | 'none'
  /** the state holds a newer registration that differs: take it */
  | 'take'
  /** the state holds the same registration with a newer number: learn the number */
  | 'learn'
  /** the state is behind what this replica holds (or lost this registration): write it */
  | 'rewrite'
  /** this replica's own registration never got its number: write it */
  | 'register';

/**
 * What a replica does about a held url whose shared entry is `shared` (its generation),
 * for the registration it holds (`local`, undefined when unstamped), `pending` when that
 * is the module's own registration here whose state write has not returned (or failed),
 * `differs` when the contents differ. An unstamped side is never a reason to write over
 * the other, or to drop it: only a pending own registration is written, since the
 * module is the source of truth.
 */
export function reconcileAction(args: {
  local: number | undefined;
  shared: number | undefined;
  pending: boolean;
  differs: boolean;
}): ReconcileAction {
  const { local, shared, pending, differs } = args;
  if (local === undefined) {
    if (pending) return differs ? 'register' : shared !== undefined ? 'learn' : 'none';
    return !differs && shared !== undefined ? 'learn' : 'none';
  }
  if (shared === undefined) return 'none';
  const newer = newerRegistration(local, shared);
  if (newer === 'shared') return differs ? 'take' : 'learn';
  if (newer === 'local') return 'rewrite';
  return 'none';
}

/**
 * What a replica knows about the registrations of the urls it holds, apart from the
 * routes themselves: the declared chains (the unpatched chains the modules registered
 * with), which of them came from the module's own registration here, the generation of
 * each registration and whether the declared chains were confirmed by the entry they
 * came with. Pure: Router and AdminModule make every registration decision here, so
 * the tests run the code the replicas run.
 */
export class RouteRegistry {
  /** The chain each route was registered with, by `routeKey`. */
  readonly base = new Map<string, string[]>();
  private own = new Set<string>();
  private confirmed = new Set<string>();
  private generations = new Map<string, number>();
  private keys = new Map<string, Set<string>>();
  private seq = new Map<string, number>();

  /** Identifies the latest registration of a url, for `learn`. */
  tokenOf(url: string): number {
    return this.seq.get(url) ?? 0;
  }

  generationOf(url: string): number | undefined {
    return this.generations.get(url);
  }

  /** The registration here is the module's own and its state write has not returned. */
  isPending(url: string): boolean {
    return this.own.has(url) && !this.generations.has(url);
  }

  isOwn(url: string): boolean {
    return this.own.has(url);
  }

  /**
   * The declared chains of this url may be used to correct a chain: they came with the
   * module's registration here, or with an entry that carried them. A chain kept from
   * before an entry that carried none (an older sender) is used for planning patches
   * only.
   */
  isConfirmed(url: string): boolean {
    return this.confirmed.has(url);
  }

  /**
   * Records a registration. `routes` are the definitions as received; `declared` is
   * what a bus message or state entry says the module declared; `generation` its number.
   * A registration of the module here is unstamped until `learn` gives it its number.
   * Returns a token for `learn`.
   */
  register(args: {
    url: string;
    routes: readonly RouteLike[];
    trusted: boolean;
    declared?: DeclaredChains;
    generation?: number;
    storedNames?: (key: string) => readonly string[];
  }): number {
    const { url, routes, trusted, declared } = args;
    const token = (this.seq.get(url) ?? 0) + 1;
    this.seq.set(url, token);
    if (trusted) {
      this.own.delete(url);
      const generation = readGeneration(args.generation);
      if (generation === undefined) this.generations.delete(url);
      else this.generations.set(url, generation);
    } else {
      this.own.add(url);
      this.generations.delete(url);
    }
    const present = new Set<string>();
    let confirmed = !trusted;
    for (const route of routes) {
      const options = route?.options;
      if (!options?.path || !options.action) continue;
      const key = routeKey(options.action, options.path);
      present.add(key);
      let known: readonly string[] | undefined;
      if (!trusted) known = options.middlewares ?? [];
      else if (declared?.[key]) {
        known = declared[key];
        confirmed = true;
      } else {
        known = keepDeclared(
          this.base.get(key),
          options.middlewares,
          args.storedNames?.(key) ?? [],
        );
      }
      if (known) this.base.set(key, [...known]);
      else this.base.delete(key);
    }
    // routes the module no longer has: their declared chains go with them
    for (const key of this.keys.get(url) ?? []) {
      if (!present.has(key)) this.base.delete(key);
    }
    this.keys.set(url, present);
    if (confirmed) this.confirmed.add(url);
    else this.confirmed.delete(url);
    return token;
  }

  /**
   * The state write of a registration returned: the registration is numbered, unless a
   * newer one was recorded meanwhile (then the number is not this replica's to learn).
   */
  learn(url: string, token: number, generation: number | undefined): boolean {
    const value = readGeneration(generation);
    if (value === undefined || this.seq.get(url) !== token) return false;
    this.generations.set(url, value);
    return true;
  }

  /** The state numbered the entry this replica holds: take the number, nothing else. */
  adoptGeneration(url: string, generation: number | undefined) {
    const value = readGeneration(generation);
    if (value !== undefined && value > (this.generations.get(url) ?? 0)) {
      this.generations.set(url, value);
    }
  }

  /** Declared chains of a shared entry that this replica lacks, taken over. */
  adoptDeclared(url: string, shared: DeclaredChains | undefined) {
    const adopt = declaredToAdopt(shared, key => this.base.get(key));
    for (const [key, chain] of Object.entries(adopt)) this.base.set(key, [...chain]);
    if (shared && Object.keys(shared).length > 0) this.confirmed.add(url);
  }

  /** A bus message for a url: dropped when the one held is newer. */
  onBus(url: string, generation: number | undefined): 'take' | 'drop' {
    return newerRegistration(this.generations.get(url), readGeneration(generation)) ===
      'local'
      ? 'drop'
      : 'take';
  }

  reconcile(url: string, shared: number | undefined, differs: boolean): ReconcileAction {
    return reconcileAction({
      local: this.generations.get(url),
      shared: readGeneration(shared),
      pending: this.isPending(url),
      differs,
    });
  }

  /**
   * A shared entry is this replica's registration to correct: it carries declared
   * chains, has the generation held, and says nothing different from what is held.
   */
  holds(url: string, entryGeneration: unknown, differs: boolean): boolean {
    const generation = readGeneration(entryGeneration);
    return (
      !differs &&
      this.confirmed.has(url) &&
      generation !== undefined &&
      generation === this.generations.get(url)
    );
  }

  /**
   * Whether a shared entry says something else than the registration held: other routes
   * (apart from the chains patches wrote) or a declared chain this replica does not
   * hold. A release that only adds a middleware to a route differs by the latter.
   */
  entryDiffers(
    held: readonly unknown[],
    entry: { routes?: readonly unknown[]; declared?: DeclaredChains },
    same: (a: unknown, b: unknown) => boolean,
  ): boolean {
    return (
      !same(
        routesWithoutMiddlewares(entry.routes ?? []),
        routesWithoutMiddlewares(held),
      ) ||
      Object.keys(declaredToAdopt(entry.declared, key => this.base.get(key))).length > 0
    );
  }

  /** The declared chains for the routes of a url, or undefined when none is known. */
  declaredOf(url: string, routes: readonly RouteLike[]): DeclaredChains | undefined {
    const declared: DeclaredChains = {};
    for (const route of routes) {
      const options = route?.options;
      if (!options?.path || !options.action) continue;
      const key = routeKey(options.action, options.path);
      const chain = this.base.get(key);
      if (chain) declared[key] = [...chain];
    }
    return Object.keys(declared).length > 0 ? declared : undefined;
  }
}

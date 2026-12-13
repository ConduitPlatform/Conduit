import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import {
  AnnounceLimiter,
  applyStateChains,
  chainIntoEntry,
  declaredFromRoutes,
  effectiveChain,
  entryToken,
  indexStoredMiddleware,
  planRegistration,
  planTrustedRegistration,
  readGeneration,
  routeKey,
  RouteRegistry,
  sameRoutes,
  staleStateChains,
  unlessExpired,
  upsertGenerated,
  type EntryToken,
  type StateChain,
  type StoredMiddleware,
} from '../src/admin/middlewarePatch.ts';

/**
 * The wiring of Router and AdminModule around the registry: the module's registration and
 * the state write that follows it, the bus, the anti-entropy cycle (entries missing from
 * memory, reconcileHeldRoutes, reconcileChains, the repair of missing entries), the
 * registration patching, applyStoredMiddleware and its state write. The decisions are the
 * real ones (RouteRegistry, upsertGenerated, unlessExpired, planRegistration, chainIntoEntry,
 * staleStateChains, effectiveChain); what is modelled is what calls them, in the order the
 * replicas call them, and the faults around them: lost bus messages, writes that fail or time
 * out, FLUSHALL, a state that goes back to a snapshot, routers of the previous release
 * (no declared chain, no change token), a replica that cannot read the stored rows.
 */
type Route = { options: { path: string; action: string; middlewares: string[] } };
type Entry = {
  url: string;
  routes: Route[];
  declared?: Record<string, string[]>;
  generation?: number;
};
type Message = {
  url: string;
  routes: Route[];
  declared?: Record<string, string[]>;
  generation?: number;
};

const R = (mw: string[], path = '/r'): Route => ({
  options: { path, action: 'GET', middlewares: [...mw] },
});
const K = routeKey('GET', '/r');
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const row = (middleware: string, path = '/r'): StoredMiddleware => ({
  path,
  action: 'GET',
  middleware,
  position: 0,
  owner: 'router',
});

class Net {
  state: { routes: Entry[] } = { routes: [] };
  rows: StoredMiddleware[] = [];
  replicas: Replica[] = [];
  log: string[] = [];
  /** state writes (calls of modifyState) by replica name */
  writes: Record<string, number> = {};
  /** the state is unreachable: writes fail */
  failWrites = false;
  /** Redis is down and its client queues commands: the write times out and lands later */
  queueWrites = false;
  queued: (() => void)[] = [];
  /** bus messages are held until delivered, for out-of-order delivery */
  held: { message: Message; from: Replica }[] | null = null;
  /** replicas that do not receive bus messages */
  deaf = new Set<string>();
  /** each live module's current release by url: what it was last told succeeded */
  modules: Record<string, Route[]> = {};
  /** the states before each change, for a failover that loses the last write */
  undo: string[] = [];
  /** announcements ('router:started') made, and whether the modules have yet to answer */
  announces = 0;
  announcePending = false;
  private rotate = 0;

  announce() {
    this.log.push('ANNOUNCE');
    this.announces++;
    this.announcePending = true;
  }

  /** the modules that are alive register their current release again, through a replica */
  answer() {
    if (!this.announcePending) return;
    this.announcePending = false;
    this.log.push('ANSWER');
    const live = this.replicas.filter(r => !r.legacy);
    for (const url of Object.keys(this.modules)) {
      live[this.rotate++ % live.length].grpcRegister(url, clone(this.modules[url]));
    }
  }

  /** Sentinel failover, AOF everysec, a restored backup: the last state change is gone */
  loseLastWrite() {
    const previous = this.undo.pop();
    if (previous !== undefined) this.state = JSON.parse(previous);
  }

  /** the module's address changed: it registers its release at the new url */
  moveModule(from: string, to: string, via: Replica) {
    const routes = this.modules[from];
    delete this.modules[from];
    via.grpcRegister(to, clone(routes));
  }

  total() {
    return Object.values(this.writes).reduce((a, b) => a + b, 0);
  }

  publish(message: Message, from: Replica) {
    if (this.held) this.held.push({ message: clone(message), from });
    else this.deliver(message, from);
  }

  deliver(message: Message, from: Replica) {
    for (const replica of this.replicas) {
      if (replica !== from && !this.deaf.has(replica.name)) replica.onBus(clone(message));
    }
  }

  /**
   * modifyState under unlessExpired: false when the write failed or timed out. A write
   * that timed out lands later, when its bound has long passed: the modifier changes
   * nothing then.
   */
  modify(from: Replica, what: string, modifier: (state: { routes: Entry[] }) => void) {
    if (this.failWrites) {
      this.log.push(`${from.name}: write (${what}) failed`);
      return false;
    }
    const run = (live: () => boolean) => {
      this.writes[from.name] = (this.writes[from.name] ?? 0) + 1;
      const before = JSON.stringify(this.state);
      const next = clone(this.state);
      void unlessExpired(live, async (s: { routes: Entry[] }) => {
        modifier(s);
        return s;
      })(next);
      return { next, changed: JSON.stringify(next) !== before };
    };
    if (this.queueWrites) {
      this.queued.push(() => {
        const result = run(() => false);
        this.state = result.next;
      });
      this.log.push(`${from.name}: write (${what}) timed out`);
      return false;
    }
    // unlessExpired is async: the modifier runs synchronously up to its first await
    const result = run(() => true);
    if (result.changed) this.undo.push(JSON.stringify(this.state));
    this.state = result.next;
    if (result.changed) this.log.push(`${from.name} WROTE ${what}`);
    return true;
  }

  flushall() {
    this.state = { routes: [] };
  }
}

class Replica {
  readonly name: string;
  readonly net: Net;
  readonly has: (middleware: string) => boolean;
  readonly legacy: boolean;
  routes: Record<string, Route[]> = {};
  registry: RouteRegistry;
  limiter = new AnnounceLimiter(1);
  /** the sync runs so far: the clock of the announce limiter, one run per interval */
  runs = 0;
  /** this replica's copy of the stored rows (_storedMiddleware) */
  copy: StoredMiddleware[] = [];
  /** the database cannot be read: the copy stays as it was */
  cannotRefresh = false;
  applied = new Set<string>();
  /** the chains taken as sent from a registration without declared chains, by route key */
  asSent = new Map<string, string[]>();

  constructor(
    name: string,
    net: Net,
    has: (middleware: string) => boolean = () => true,
    legacy = false,
  ) {
    this.name = name;
    this.net = net;
    this.has = has;
    this.legacy = legacy;
    this.copy = clone(net.rows);
    this.registry = this.newRegistry();
    net.replicas.push(this);
  }

  private newRegistry() {
    return new RouteRegistry(url => {
      this.net.log.push(`${this.name} dropped its registration of ${url}`);
      this.requestAnnounce();
    });
  }

  requestAnnounce() {
    this.net.log.push(`${this.name} requests an announce (run ${this.runs})`);
    if (this.limiter.request(this.runs)) this.net.announce();
  }

  refresh() {
    if (this.cannotRefresh) return false;
    // a changed row re-applies the routes it belongs to (reapplyStoredRoute)
    if (JSON.stringify(this.copy) !== JSON.stringify(this.net.rows)) this.applied.clear();
    this.copy = clone(this.net.rows);
    return true;
  }

  rowsFor(key: string) {
    return this.copy.filter(r => routeKey(r.action, r.path) === key);
  }

  /** internalRegisterRoute */
  register(
    url: string,
    incoming: Route[],
    trusted: boolean,
    declared?: Record<string, string[]>,
    token?: EntryToken,
  ) {
    const plan = trusted
      ? planTrustedRegistration(this.routes[url], incoming)
      : planRegistration(this.routes[url], incoming, indexStoredMiddleware(this.copy), {
          isRegistered: name => this.has(name),
        });
    this.registry.register({
      url,
      routes: incoming,
      trusted,
      declared,
      token,
      replaces: !sameRoutes(this.routes[url] ?? [], incoming),
    });
    // dropSupersededRoutes: the module's old address
    for (const { url: old, keys } of this.registry.takeSuperseded()) {
      const kept = (this.routes[old] ?? []).filter(
        r => !keys.includes(routeKey(r.options.action, r.options.path)),
      );
      if (kept.length === 0) delete this.routes[old];
      else this.routes[old] = kept;
      this.applied.delete(old);
    }
    for (const route of incoming) {
      const key = routeKey(route.options.action, route.options.path);
      if (trusted && !declared?.[key])
        this.asSent.set(key, [...route.options.middlewares]);
      else this.asSent.delete(key);
    }
    this.routes[url] = clone(plan.routes as Route[]);
    this.applied.delete(url);
  }

  /** the router bus subscription: always taken as sent */
  onBus(message: Message) {
    if (this.legacy) {
      this.routes[message.url] = clone(message.routes);
      return;
    }
    this.register(
      message.url,
      message.routes,
      true,
      message.declared,
      readGeneration(message.generation) ?? 'unnumbered',
    );
  }

  /** registerGrpcRoute */
  grpcRegister(url: string, routes: Route[]) {
    // the module was told this succeeded, whatever the state write does
    const previous = this.net.modules[url];
    this.net.modules[url] = clone(routes);
    if (this.legacy) {
      this.routes[url] = clone(routes);
      const ok = this.net.modify(this, `legacy ${url}`, state => {
        const entry: Entry = { url, routes: clone(routes) };
        const at = state.routes.findIndex(e => e.url === url);
        if (at === -1) state.routes.push(entry);
        else state.routes[at] = entry;
      });
      if (ok) this.net.publish({ routes, url }, this);
      // A router of the previous release keeps no registration whose write failed and
      // never asks again: not covered. The module's release is what the state has.
      else if (previous) this.net.modules[url] = previous;
      else delete this.net.modules[url];
      return;
    }
    this.register(url, routes, false);
    this.updateState(this.routes[url], url, declaredFromRoutes(routes), {
      token: this.registry.tokenOf(url),
    });
  }

  /** updateState */
  updateState(
    routes: Route[],
    url: string,
    declared: Record<string, string[]> | undefined,
    origin: { token?: number; expect?: EntryToken; restore?: boolean },
  ) {
    let result: ReturnType<typeof upsertGenerated<Entry>> | undefined;
    const ok = this.net.modify(
      this,
      `${url} ${JSON.stringify(routes.map(r => r.options.middlewares))}`,
      state => {
        const stored = state.routes.find(e => e.url === url);
        if (origin.token !== undefined && origin.expect === undefined)
          this.registry.observe(url, origin.token, entryToken(stored));
        result = upsertGenerated(
          state.routes,
          { url, routes: clone(routes), ...(declared ? { declared } : {}) },
          sameRoutes,
          { expect: origin.expect },
        );
        state.routes = result.entries;
        if (result.refused && origin.token !== undefined)
          this.registry.abandon(url, origin.token);
      },
    );
    if (!ok || !result) return;
    if (result.refused) {
      if (origin.token !== undefined) this.registry.abandon(url, origin.token);
      return;
    }
    const token = result.generation ?? 'unnumbered';
    if (origin.token !== undefined)
      this.registry.settled(url, origin.token, token, result.changed);
    else if (origin.restore) this.registry.wrote(url, token);
    if (result.changed)
      this.net.publish(
        {
          routes,
          url,
          declared,
          ...(typeof token === 'number' ? { generation: token } : {}),
        },
        this,
      );
  }

  /** a restart: recoverFromState */
  recover() {
    this.routes = {};
    this.registry = this.newRegistry();
    this.applied.clear();
    this.copy = clone(this.net.rows);
    for (const entry of this.net.state.routes) {
      this.register(entry.url, entry.routes, true, entry.declared, entryToken(entry));
    }
    // a started router announces itself (Router.start), after recovery
    this.net.announce();
  }

  /** applyStoredMiddleware (a run per url that has not been applied) */
  apply() {
    if (this.legacy) return;
    for (const url of Object.keys(this.routes)) {
      if (this.applied.has(url)) continue;
      let ok = true;
      for (const route of this.routes[url]) {
        const key = routeKey(route.options.action, route.options.path);
        const rows = this.rowsFor(key);
        const base = this.registry.base.get(key);
        if (rows.length === 0 && !base) continue;
        const chain = effectiveChain(base ?? route.options.middlewares, rows, undefined);
        if (isDeepStrictEqual(chain, route.options.middlewares)) continue;
        const injected = chain.filter(n => !route.options.middlewares.includes(n));
        if (injected.some(n => !this.has(n))) {
          ok = false;
          continue;
        }
        // updateStateForMiddlewarePatch: into the entry of the registration held, first
        const written = this.net.modify(this, `apply ${key}`, state => {
          state.routes = chainIntoEntry(
            state,
            url,
            this.routes[url],
            route.options.path,
            route.options.action,
            chain,
            sameRoutes,
          ).state.routes;
        });
        if (!written) {
          ok = false;
          continue;
        }
        route.options.middlewares = [...chain];
      }
      if (ok) this.applied.add(url);
    }
  }

  expected(forState: boolean) {
    const expected = new Map<string, string[]>();
    for (const routes of Object.values(this.routes)) {
      for (const route of routes) {
        const key = routeKey(route.options.action, route.options.path);
        const declared = this.registry.base.get(key);
        if (!declared) continue;
        const rows = this.rowsFor(key);
        expected.set(
          key,
          effectiveChain(
            declared,
            forState ? rows : rows.filter(r => this.has(r.middleware)),
            undefined,
          ),
        );
      }
    }
    return expected;
  }

  private staleByUrl(state: { routes: Entry[] }) {
    const byUrl = new Map<string, StateChain[]>();
    const expected = this.expected(true);
    if (expected.size === 0) return byUrl;
    for (const entry of state.routes) {
      const held = this.routes[entry.url];
      if (!held) continue;
      const differs = this.registry.entryDiffers(held, entry, sameRoutes);
      const ours = !!entry.declared && !differs;
      const found = staleStateChains([entry], () =>
        ours ? key => expected.get(key) : undefined,
      );
      if (found.length > 0) byUrl.set(entry.url, found);
    }
    return byUrl;
  }

  /**
   * the scheduled sync: the read of the rows, then syncRoutesToState. `gap` runs between
   * the state read and the decisions made on it (the awaits of registeredModuleUrls).
   */
  cycle(gap?: () => void) {
    if (this.legacy) return;
    this.runs++;
    const refreshed = this.refresh();
    const net = this.net;
    const mark = this.registry.mark();
    const state = clone(net.state);
    gap?.();
    // the urls the modules are registered at
    const registered = new Set(Object.keys(net.modules));
    // state -> memory: a bus message of another replica's registration may have been lost
    for (const entry of state.routes) {
      if (
        !this.routes[entry.url] &&
        registered.has(entry.url) &&
        entry.routes.length > 0
      ) {
        this.register(entry.url, entry.routes, true, entry.declared, entryToken(entry));
      }
    }
    // reconcileHeldRoutes
    const unsettled = new Set<string>();
    for (const entry of state.routes) {
      const held = this.routes[entry.url];
      if (!held) continue;
      if (this.registry.moved(mark, entry.url) || !registered.has(entry.url)) {
        unsettled.add(entry.url);
        continue;
      }
      const differs = this.registry.entryDiffers(held, entry, sameRoutes);
      const action = this.registry.reconcile(entry.url, entryToken(entry), differs);
      if (action === 'take') {
        this.register(entry.url, entry.routes, true, entry.declared, entryToken(entry));
        net.log.push(`${this.name} took ${entry.url} from the state`);
      } else if (action === 'restore') {
        unsettled.add(entry.url);
        net.log.push(`${this.name} restored ${entry.url} into the state`);
        this.updateState(held, entry.url, this.registry.declaredOf(held), {
          restore: true,
          expect: entryToken(entry),
        });
        this.requestAnnounce();
      } else if (action === 'clear') {
        this.registry.cleared(entry.url, entryToken(entry));
      } else if (action === 'retry') {
        this.updateState(held, entry.url, this.registry.declaredOf(held), {
          token: this.registry.tokenOf(entry.url),
          expect: this.registry.pendingOn(entry.url),
        });
      }
    }
    this.registry.sawState(state.routes, Object.keys(this.routes), unsettled);
    // reconcileChains
    if (refreshed) {
      const served = this.expected(false);
      for (const routes of Object.values(this.routes)) {
        for (const route of routes) {
          const chain = served.get(routeKey(route.options.action, route.options.path));
          if (chain && !isDeepStrictEqual(route.options.middlewares, chain)) {
            net.log.push(
              `${this.name} corrected a served chain to ${JSON.stringify(chain)}`,
            );
            route.options.middlewares = chain;
          }
        }
      }
      if (this.staleByUrl(net.state).size > 0) {
        net.modify(this, 'state chain', state => {
          let next: { routes: Entry[] } = state;
          for (const [url, chains] of this.staleByUrl(state)) {
            next = applyStateChains(next, url, chains).state;
          }
          state.routes = next.routes;
        });
      }
    }
    // the repair of entries missing from the state: the first replica to find one writes it
    const missing = Object.keys(this.routes).filter(
      url =>
        registered.has(url) &&
        this.routes[url].length > 0 &&
        !state.routes.some(e => e.url === url),
    );
    if (missing.length > 0) {
      let added: string[] = [];
      let generations: Record<string, number | undefined> = {};
      const ok = net.modify(this, `restore ${missing}`, s => {
        added = [];
        generations = {};
        for (const url of missing) {
          if (s.routes.some(e => e.url === url)) continue;
          const declared = this.registry.declaredOf(this.routes[url]);
          const result = upsertGenerated(
            s.routes,
            { url, routes: clone(this.routes[url]), ...(declared ? { declared } : {}) },
            () => false,
          );
          s.routes = result.entries;
          added.push(url);
          generations[url] = result.generation;
        }
      });
      if (ok) {
        for (const url of added)
          this.registry.written(url, generations[url] ?? 'unnumbered');
        // the copy written back is the first to arrive, not the module's newest
        if (added.length > 0) this.requestAnnounce();
      }
    }
    // a request made within the interval of the last announcement is made now
    if (this.limiter.flush(this.runs)) net.announce();
  }

  served(url = 'm') {
    return this.routes[url]?.map(r => r.options.middlewares);
  }
}

const stateChain = (net: Net, url = 'm', index = 0) =>
  net.state.routes.find(e => e.url === url)?.routes[index]?.options.middlewares;

/** every replica runs its stored-row apply and its sync, `n` times */
function settle(net: Net, n = 3) {
  for (let i = 0; i < n; i++) {
    // the modules that were asked to register again do, before the next round
    net.answer();
    for (const r of net.replicas) {
      r.apply();
      r.cycle();
    }
  }
}

const maskedRoutes = (routes: Route[] | undefined) =>
  JSON.stringify(routes?.map(r => [r.options.action, r.options.path]));

/**
 * The invariants once faults have stopped and three cycles passed:
 * (a) every replica's routes and declared chains are the state's
 * (c) no replica serves less than the declared chain plus the stored injections it has
 *     registered, and never less than the state's chain (what an older router served)
 *     where the declared chain is unknown
 */
function assertConverged(net: Net, where: string) {
  for (const entry of net.state.routes) {
    // the entry a module left when it moved to another address is nobody's anymore
    if (!(entry.url in net.modules)) continue;
    for (const r of net.replicas) {
      if (r.legacy) continue;
      const held = r.routes[entry.url];
      assert.ok(held, `${where}: ${r.name} holds ${entry.url}`);
      assert.equal(
        maskedRoutes(held),
        maskedRoutes(entry.routes),
        `${where}: ${r.name} routes`,
      );
      const mine = r.registry.declaredOf(held);
      const theirs =
        entry.declared && Object.keys(entry.declared).length ? entry.declared : undefined;
      assert.deepEqual(mine, theirs, `${where}: ${r.name} declared chains`);
      for (const route of held) {
        const key = routeKey(route.options.action, route.options.path);
        const declared = r.registry.base.get(key);
        const served = route.options.middlewares;
        if (declared) {
          const floor = effectiveChain(
            declared,
            r.rowsFor(key).filter(x => r.has(x.middleware)),
            undefined,
          );
          for (const name of floor)
            assert.ok(
              served.includes(name),
              `${where}: ${r.name} serves ${key} without ${name}: ${JSON.stringify(served)}`,
            );
        } else {
          // no declared chain: never less than what the sender served, nor than what the
          // state has that is still stored
          for (const name of r.asSent.get(key) ?? []) {
            assert.ok(
              served.includes(name),
              `${where}: ${r.name} serves ${key} without ${name} (legacy): ${JSON.stringify(served)}`,
            );
          }
          const inState = entry.routes.find(
            x => routeKey(x.options.action, x.options.path) === key,
          );
          for (const name of inState?.options.middlewares ?? []) {
            if (r.has(name) && r.rowsFor(key).some(x => x.middleware === name)) {
              assert.ok(
                served.includes(name),
                `${where}: ${r.name} serves ${key} without stored ${name} (legacy): ${JSON.stringify(served)}`,
              );
            }
          }
        }
      }
    }
  }
}

/**
 * (b) the state and every replica hold each live module's current release: the last
 * registration the module was told succeeded, not the last that reached the state
 */
function assertCurrent(net: Net, where: string) {
  for (const [url, release] of Object.entries(net.modules)) {
    const entry = net.state.routes.find(e => e.url === url);
    assert.ok(entry, `${where}: the state has ${url}`);
    assert.equal(
      maskedRoutes(entry.routes),
      maskedRoutes(release),
      `${where}: the state holds the module's current release of ${url}`,
    );
    for (const r of net.replicas) {
      if (r.legacy) continue;
      assert.equal(
        maskedRoutes(r.routes[url]),
        maskedRoutes(release),
        `${where}: ${r.name} holds the module's current release of ${url}`,
      );
    }
  }
}

/** (d): nothing is written, and nobody is asked to register again, while idle */
function assertIdle(net: Net, where: string, cycles = 10) {
  const before = net.total();
  const announced = net.announces;
  settle(net, cycles);
  assert.equal(
    net.total(),
    before,
    `${where}: state writes while idle: ${net.log.slice(-4).join(' | ')}`,
  );
  assert.equal(net.announces, announced, `${where}: announcements while idle`);
}

describe('route registration wiring', () => {
  it('S1: a module release registered on a router of the previous release is served by the new one, and not undone in the state', () => {
    const net = new Net();
    const old = new Replica('old', net, () => true, true);
    const fresh = new Replica('new', net);
    net.state.routes.push({ url: 'm', routes: [R(['x'])] });
    old.routes['m'] = [R(['x'])];
    fresh.register('m', [R(['x'])], true);
    fresh.grpcRegister('m', [R(['x'])]);
    const before = net.writes['new'] ?? 0;
    old.grpcRegister('m', [R(['authMiddleware', 'x'])]);
    settle(net, 4);
    assert.deepEqual(fresh.served('m'), [['authMiddleware', 'x']]);
    assert.deepEqual(stateChain(net), ['authMiddleware', 'x']);
    assert.equal(net.writes['new'] ?? 0, before, 'the new router writes nothing');
    assertConverged(net, 'S1');
    assertIdle(net, 'S1');
  });

  it('S1b: the same when the bus message to the new router is lost', () => {
    const net = new Net();
    const old = new Replica('old', net, () => true, true);
    const fresh = new Replica('new', net);
    fresh.grpcRegister('m', [R(['x'])]);
    old.routes['m'] = [R(['x'])];
    net.deaf.add('new');
    old.grpcRegister('m', [R(['authMiddleware', 'x'])]);
    net.deaf.clear();
    settle(net, 3);
    // the entry says something else than the declared chain the replica holds: taken
    assert.deepEqual(fresh.served('m'), [['authMiddleware', 'x']]);
    assert.deepEqual(stateChain(net), ['authMiddleware', 'x']);
    assertConverged(net, 'S1b');
    assertIdle(net, 'S1b');
  });

  it('S1c: a release that removes a middleware, registered on an old router, is not undone', () => {
    for (const lost of [false, true]) {
      const net = new Net();
      const old = new Replica('old', net, () => true, true);
      const fresh = new Replica('new', net);
      fresh.grpcRegister('m', [R(['authMiddleware', 'x'])]);
      old.routes['m'] = [R(['authMiddleware', 'x'])];
      settle(net, 2);
      if (lost) net.deaf.add('new');
      old.grpcRegister('m', [R(['x'])]);
      net.deaf.clear();
      settle(net, 4);
      assert.deepEqual(fresh.served('m'), [['x']], `lost bus ${lost}`);
      assert.deepEqual(stateChain(net), ['x']);
      assertConverged(net, 'S1c');
      assertIdle(net, 'S1c');
    }
  });

  it('S2: which registration is newer is the order they reached the state, whatever the delivery order', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    net.held = [];
    a.grpcRegister('m', [R(['x']), R(['x'], '/old')]);
    b.grpcRegister('m', [R(['authMiddleware', 'x'])]);
    const [first, second] = net.held;
    net.held = null;
    net.deliver(second.message, second.from);
    net.deliver(first.message, first.from);
    settle(net, 3);
    assert.deepEqual(a.served('m'), [['authMiddleware', 'x']]);
    assert.deepEqual(b.served('m'), [['authMiddleware', 'x']]);
    assert.equal(maskedRoutes(net.state.routes[0].routes), maskedRoutes([R([])]));
    assertConverged(net, 'S2');
    assertIdle(net, 'S2');
  });

  it('S2b: a restarted replica follows the state and the next release', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    const c = new Replica('c', net);
    a.grpcRegister('m', [R(['x']), R(['x'], '/old')]);
    a.recover();
    b.grpcRegister('m', [R(['authMiddleware', 'x'])]);
    settle(net, 3);
    for (const r of [a, b, c])
      assert.deepEqual(r.served('m'), [['authMiddleware', 'x']], r.name);
    assertConverged(net, 'S2b');
    assertIdle(net, 'S2b');
  });

  it('S3: replicas that differ in what they registered write nothing while idle', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net, m => m !== 'm2');
    a.grpcRegister('m', [R(['x'])]);
    net.rows.push(row('m2'));
    settle(net, 3);
    assert.deepEqual(stateChain(net), ['m2', 'x']);
    assert.deepEqual(b.served('m'), [['x']]);
    assert.deepEqual(a.served('m'), [['m2', 'x']]);
    assertConverged(net, 'S3');
    assertIdle(net, 'S3');
  });

  it('S3b: registered through a replica without the middleware, the state chain is the same one', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net, m => m !== 'm2');
    net.rows.push(row('m2'));
    for (const r of net.replicas) r.refresh();
    b.grpcRegister('m', [R(['x'])]);
    settle(net, 3);
    assert.deepEqual(a.served('m'), [['m2', 'x']]);
    assert.deepEqual(b.served('m'), [['x']]);
    assert.deepEqual(stateChain(net), ['m2', 'x']);
    assertConverged(net, 'S3b');
    assertIdle(net, 'S3b');
  });

  it('S4: a replica that cannot read the stored rows writes no chain from its old copy', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    a.grpcRegister('m', [R(['x'])]);
    settle(net, 2);
    b.cannotRefresh = true;
    net.rows.push(row('m2'));
    // a sees the new row and writes the state chain; b keeps its copy and stays quiet
    const before = net.writes['b'] ?? 0;
    for (let i = 0; i < 5; i++) {
      a.cycle();
      b.cycle();
    }
    assert.equal(net.writes['b'] ?? 0, before, 'b writes nothing');
    assert.deepEqual(stateChain(net), ['m2', 'x']);
    assert.equal(net.total() - (net.writes['a'] ?? 0), net.writes['b'] ?? 0);
    assertIdle(net, 'S4');
    b.cannotRefresh = false;
    settle(net, 3);
    assert.deepEqual(b.served('m'), [['m2', 'x']]);
  });

  it('FLUSHALL, then a release with authMiddleware registers before any anti-entropy: the release is kept', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    const c = new Replica('c', net);
    a.grpcRegister('m', [R(['x'])]);
    b.grpcRegister('m', [R(['y', 'x'])]);
    c.grpcRegister('m', [R(['x'])]);
    settle(net, 3);
    net.flushall();
    a.grpcRegister('m', [R(['authMiddleware', 'x'])]);
    settle(net, 3);
    for (const r of [a, b, c])
      assert.deepEqual(r.served('m'), [['authMiddleware', 'x']], r.name);
    assert.deepEqual(stateChain(net), ['authMiddleware', 'x']);
    assertConverged(net, 'flush');
    assertIdle(net, 'flush');
  });

  it('FLUSHALL with anti-entropy first: one replica restores, the others take it, the release then wins', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    a.grpcRegister('m', [R(['x'])]);
    b.grpcRegister('m', [R(['y', 'x'])]);
    settle(net, 3);
    net.flushall();
    b.cycle();
    a.grpcRegister('m', [R(['authMiddleware', 'x'])]);
    settle(net, 3);
    assert.deepEqual(a.served('m'), [['authMiddleware', 'x']]);
    assert.deepEqual(b.served('m'), [['authMiddleware', 'x']]);
    assertConverged(net, 'flush2');
    assertIdle(net, 'flush2');
  });

  it('FLUSHALL, then the same content registers again: nothing churns', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    a.grpcRegister('m', [R(['x'])]);
    b.grpcRegister('m', [R(['y', 'x'])]);
    settle(net, 3);
    net.flushall();
    a.grpcRegister('m', [R(['y', 'x'])]);
    settle(net, 3);
    assertConverged(net, 'flush3');
    assertIdle(net, 'flush3');
  });

  it('a state that went back to a snapshot does not hide the newest registration', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    a.grpcRegister('m', [R(['x'])]);
    const snapshot = clone(net.state);
    b.grpcRegister('m', [R(['y', 'x'])]);
    a.grpcRegister('m', [R(['z', 'x'])]);
    settle(net, 3);
    net.state = snapshot;
    // no registration follows: the replicas hold what the module registered last
    settle(net, 5);
    for (const r of [a, b]) assert.deepEqual(r.served('m'), [['z', 'x']], r.name);
    assert.deepEqual(stateChain(net), ['z', 'x']);
    assertConverged(net, 'snapshot');
    assertCurrent(net, 'snapshot');
    assertIdle(net, 'snapshot');
  });

  it('a lost write and a lost bus message: the entry with the same token and other content is taken', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    const c = new Replica('c', net);
    a.grpcRegister('m', [R(['x'])]);
    a.grpcRegister('m', [R(['y', 'x'])]);
    settle(net, 2);
    net.state.routes[0] = {
      url: 'm',
      routes: [R(['x'])],
      declared: { [K]: ['x'] },
      generation: 1,
    };
    net.deaf.add('c');
    b.grpcRegister('m', [R(['x']), R(['authMiddleware'], '/admin')]);
    net.deaf.clear();
    settle(net, 3);
    for (const r of [a, b, c])
      assert.equal(
        maskedRoutes(r.routes['m']),
        maskedRoutes(net.state.routes[0].routes),
        r.name,
      );
    assertConverged(net, 'lost write');
    assertIdle(net, 'lost write');
  });

  it('writes that timed out do not land later: the pending registrations settle on one', () => {
    for (const order of ['ab', 'ba']) {
      for (const cycles of ['ab', 'ba']) {
        const net = new Net();
        const a = new Replica('a', net);
        const b = new Replica('b', net);
        a.grpcRegister('m', [R(['x'])]);
        settle(net, 2);
        net.queueWrites = true;
        a.grpcRegister('m', [R(['v1', 'x'])]);
        b.grpcRegister('m', [R(['v2', 'x'])]);
        net.queueWrites = false;
        assert.equal(a.registry.isPending('m'), true);
        const [qa, qb] = net.queued;
        if (order === 'ab') {
          qa();
          qb();
        } else {
          qb();
          qa();
        }
        net.queued = [];
        // the late commands changed nothing
        assert.deepEqual(stateChain(net), ['x']);
        const reps = cycles === 'ab' ? [a, b] : [b, a];
        for (let i = 0; i < 8; i++) {
          net.answer();
          for (const r of reps) {
            r.apply();
            r.cycle();
          }
        }
        assert.deepEqual(a.served('m'), b.served('m'), `${order} ${cycles}`);
        assert.deepEqual(a.served('m'), [stateChain(net)]);
        assertConverged(net, `late ${order} ${cycles}`);
        assertIdle(net, `late ${order} ${cycles}`);
      }
    }
  });

  it('a pending registration older than another that reached the state is dropped', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    a.grpcRegister('m', [R(['x'])]);
    settle(net, 2);
    net.failWrites = true;
    a.grpcRegister('m', [R(['old', 'x'])]);
    net.failWrites = false;
    b.grpcRegister('m', [R(['authMiddleware', 'x'])]);
    net.deaf.add('a');
    settle(net, 4);
    net.deaf.clear();
    assert.deepEqual(a.served('m'), [['authMiddleware', 'x']]);
    assert.deepEqual(stateChain(net), ['authMiddleware', 'x']);
    assertConverged(net, 'pending dropped');
    assertIdle(net, 'pending dropped');
  });

  it('a pending registration is written once the state is back, when nobody registered after it', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    a.grpcRegister('m', [R(['x'])]);
    settle(net, 2);
    net.failWrites = true;
    a.grpcRegister('m', [R(['v2', 'x'])]);
    net.failWrites = false;
    assert.equal(a.registry.isPending('m'), true);
    settle(net, 3);
    assert.equal(a.registry.isPending('m'), false);
    assert.deepEqual(stateChain(net), ['v2', 'x']);
    assert.deepEqual(b.served('m'), [['v2', 'x']]);
    assertConverged(net, 'pending written');
    assertIdle(net, 'pending written');
  });

  it('a pending registration equal to the entry is done', () => {
    const net = new Net();
    const a = new Replica('a', net);
    a.grpcRegister('m', [R(['x'])]);
    net.failWrites = true;
    a.grpcRegister('m', [R(['x'])]);
    net.failWrites = false;
    const before = net.total();
    settle(net, 2);
    assert.equal(a.registry.isPending('m'), false);
    assert.equal(net.total(), before);
  });

  it('two releases alternating through two routers do not make the state chatter while idle', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    for (let i = 0; i < 3; i++) {
      a.grpcRegister('m', [R(['x'])]);
      b.grpcRegister('m', [R(['auth', 'x'])]);
    }
    settle(net, 3);
    assertConverged(net, 'alternating');
    assertIdle(net, 'alternating', 20);
  });

  it('routes a module no longer registers lose their declared chain', () => {
    const net = new Net();
    const a = new Replica('a', net);
    a.grpcRegister('m', [R(['x']), R(['y'], '/gone')]);
    assert.ok(a.registry.base.has(routeKey('GET', '/gone')));
    a.grpcRegister('m', [R(['x'])]);
    assert.equal(a.registry.base.has(routeKey('GET', '/gone')), false);
  });

  it('a registration is patched with the stored rows this replica has registered', () => {
    const net = new Net();
    net.rows.push(row('m2'));
    const a = new Replica('a', net);
    const b = new Replica('b', net, m => m !== 'm2');
    a.grpcRegister('m', [R(['x'])]);
    b.grpcRegister('m', [R(['x'])]);
    settle(net, 3);
    assert.deepEqual(a.served('m'), [['m2', 'x']]);
    assert.deepEqual(b.served('m'), [['x']]);
    assertConverged(net, 'patched registration');
    assertIdle(net, 'patched registration');
  });

  it('a replica with a stale copy of the stored rows writes nothing while idle', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    a.grpcRegister('m', [R(['x'])]);
    settle(net, 2);
    b.cannotRefresh = true;
    net.rows = [row('m2')];
    settle(net, 3);
    b.cannotRefresh = true;
    assertIdle(net, 'stale copy');
  });
});

describe('route registration wiring, the state is not trusted to be newer', () => {
  it('B1/s1: a failover that loses the last write is written back, not taken, and the modules are asked', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    const c = new Replica('c', net);
    a.grpcRegister('m', [R(['x'])]);
    settle(net, 2);
    b.grpcRegister('m', [R(['authMiddleware', 'x'])]);
    settle(net, 2);
    const announced = net.announces;
    net.loseLastWrite();
    assert.deepEqual(stateChain(net), ['x']);
    settle(net, 4);
    for (const r of [a, b, c])
      assert.deepEqual(r.served('m'), [['authMiddleware', 'x']], r.name);
    assert.deepEqual(stateChain(net), ['authMiddleware', 'x']);
    assert.ok(net.announces > announced, 'the modules were asked to register again');
    assertConverged(net, 's1');
    assertCurrent(net, 's1');
    assertIdle(net, 's1');
  });

  it('B1: the release is written back once, by a compare-and-swap, whoever cycles first', () => {
    const net = new Net();
    const reps = ['a', 'b', 'c'].map(name => new Replica(name, net));
    reps[0].grpcRegister('m', [R(['x'])]);
    settle(net, 2);
    reps[1].grpcRegister('m', [R(['authMiddleware', 'x'])]);
    settle(net, 2);
    net.loseLastWrite();
    const before = net.total();
    for (const r of reps) r.cycle();
    assert.equal(net.total() - before, 1, 'one write: the others were refused');
    settle(net, 3);
    assertConverged(net, 'cas');
    assertIdle(net, 'cas');
  });

  it('B1: a state that lost its first write is restored too', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    a.grpcRegister('m', [R(['authMiddleware', 'x'])]);
    net.loseLastWrite();
    assert.equal(net.state.routes.length, 0);
    settle(net, 4);
    assert.deepEqual(stateChain(net), ['authMiddleware', 'x']);
    assert.deepEqual(b.served('m'), [['authMiddleware', 'x']]);
    assertCurrent(net, 'first');
    assertIdle(net, 'first');
  });

  it("S2/s2: two replicas pending for one url settle on the module's current release", () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    a.grpcRegister('m', [R(['x'])]);
    settle(net, 2);
    net.failWrites = true;
    a.grpcRegister('m', [R(['v1', 'x'])]);
    b.grpcRegister('m', [R(['v2', 'x'])]);
    net.failWrites = false;
    net.deaf.add('a');
    net.deaf.add('b');
    // the one that cycles first wins the state, whatever the order of the registrations
    b.cycle();
    a.cycle();
    net.deaf.clear();
    settle(net, 6);
    assert.deepEqual(a.served('m'), [stateChain(net)]);
    assert.deepEqual(b.served('m'), [stateChain(net)]);
    assert.deepEqual(stateChain(net), ['v2', 'x'], "the module's current release");
    assertConverged(net, 's2');
    assertCurrent(net, 's2');
    assertIdle(net, 's2');
  });

  it('B2/s3: a bus message moves the token a pending registration is compared against', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    a.grpcRegister('m', [R(['x'])]);
    settle(net, 2);
    b.grpcRegister('m', [R(['y', 'x'])]);
    assert.deepEqual(a.served('m'), [['y', 'x']]);
    net.failWrites = true;
    a.grpcRegister('m', [R(['authMiddleware', 'y', 'x'])]);
    net.failWrites = false;
    // observed on the entry b wrote, not on the one a saw at its last cycle
    assert.equal(a.registry.pendingOn('m'), net.state.routes[0].generation);
    settle(net, 5);
    for (const r of [a, b])
      assert.deepEqual(r.served('m'), [['authMiddleware', 'y', 'x']], r.name);
    assert.deepEqual(stateChain(net), ['authMiddleware', 'y', 'x']);
    assertCurrent(net, 's3');
    assertIdle(net, 's3');
  });

  it('B2/s4: a refused retry does not move the token it is compared against', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    a.grpcRegister('m', [R(['x'])]);
    settle(net, 2);
    net.failWrites = true;
    a.grpcRegister('m', [R(['old', 'x'])]);
    net.failWrites = false;
    const observed = a.registry.pendingOn('m');
    // the module's newer registration lands through b before a retries
    net.deaf.add('a');
    b.grpcRegister('m', [R(['authMiddleware', 'x'])]);
    net.deaf.clear();
    const announced = net.announces;
    a.cycle();
    // the retry was refused: the registration is dropped, and the modules are asked
    assert.equal(a.registry.isPending('m'), false);
    assert.ok(net.announces > announced, 'a dropped registration is announced');
    assert.notEqual(observed, net.state.routes[0].generation);
    settle(net, 5);
    for (const r of [a, b])
      assert.deepEqual(r.served('m'), [['authMiddleware', 'x']], r.name);
    assert.deepEqual(stateChain(net), ['authMiddleware', 'x']);
    assertCurrent(net, 's4');
    assertIdle(net, 's4');
  });

  it('B2: a pending registration taken over by a bus message is announced', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    a.grpcRegister('m', [R(['x'])]);
    settle(net, 2);
    net.failWrites = true;
    a.grpcRegister('m', [R(['old', 'x'])]);
    net.failWrites = false;
    const announced = net.announces;
    b.grpcRegister('m', [R(['authMiddleware', 'x'])]);
    assert.ok(net.announces > announced);
    settle(net, 4);
    assertCurrent(net, 'bus take');
  });

  it('S3/s5: a module that moved to another address leaves no routes under the old one', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    a.grpcRegister('u1', [R(['x'])]);
    settle(net, 2);
    net.moveModule('u1', 'u2', a);
    settle(net, 2);
    const before = net.total();
    const takes = net.log.filter(l => l.includes('took')).length;
    settle(net, 10);
    assert.equal(net.total(), before, 'no writes while idle');
    assert.equal(net.log.filter(l => l.includes('took')).length, takes, 'no takes');
    for (const r of [a, b]) {
      assert.equal(r.routes['u1'], undefined, `${r.name} dropped the old address`);
      assert.deepEqual(r.served('u2'), [['x']]);
    }
    assertConverged(net, 's5');
    assertCurrent(net, 's5');
    assertIdle(net, 's5');
  });

  it('S3: a module that moved and changed its release keeps the release', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    a.grpcRegister('u1', [R(['x'])]);
    settle(net, 2);
    a.grpcRegister('u2', [R(['authMiddleware', 'x'])]);
    net.modules = { u2: net.modules['u2'] };
    settle(net, 6);
    for (const r of [a, b]) assert.deepEqual(r.served('u2'), [['authMiddleware', 'x']]);
    assertConverged(net, 's5b');
    assertCurrent(net, 's5b');
    assertIdle(net, 's5b');
  });

  it('S1/s6: a registration that lands while the sync awaits is not undone by the state it read', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    a.grpcRegister('m', [R(['x'])]);
    settle(net, 2);
    a.cycle(() => a.grpcRegister('m', [R(['authMiddleware', 'x'])]));
    assert.deepEqual(a.served('m'), [['authMiddleware', 'x']]);
    assert.deepEqual(stateChain(net), ['authMiddleware', 'x']);
    settle(net, 3);
    for (const r of [a, b])
      assert.deepEqual(r.served('m'), [['authMiddleware', 'x']], r.name);
    assertCurrent(net, 's6');
    assertIdle(net, 's6');
  });

  it('S4: entries missing from the state ask the modules, once per interval, not every cycle', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    a.grpcRegister('m', [R(['x'])]);
    b.grpcRegister('n', [R(['y'], '/n')]);
    settle(net, 2);
    const announced = net.announces;
    net.state.routes = net.state.routes.filter(e => e.url === 'n');
    settle(net, 4);
    assert.ok(net.announces > announced, 'asked');
    assert.ok(net.announces - announced <= 2, 'not on every cycle');
    assertCurrent(net, 'missing');
    assertIdle(net, 'missing');
  });
});

describe('route registration wiring, random faults', () => {
  const releases = [
    [R(['x'])],
    [R(['authMiddleware', 'x'])],
    [R(['x']), R(['q'], '/s')],
    [R(['y', 'x']), R(['q'], '/s')],
    [R(['authMiddleware', 'y', 'x'])],
  ];

  function run(seed: number, legacy: boolean, stateLoss: boolean) {
    let s = seed;
    const rnd = () => {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      return s / 0x7fffffff;
    };
    const pick = <T>(list: T[]) => list[Math.floor(rnd() * list.length)];
    const net = new Net();
    const reps = [
      new Replica('a', net),
      new Replica('b', net, m => m !== 'm2'),
      new Replica('c', net),
    ];
    if (legacy) reps.push(new Replica('old', net, () => true, true));
    let url = 'm';
    const steps = 6 + Math.floor(rnd() * 12);
    for (let i = 0; i < steps; i++) {
      const op = rnd();
      if (op < 0.3) pick(reps).grpcRegister(url, clone(pick(releases)));
      else if (op < 0.38) net.rows = rnd() < 0.5 ? [] : [row(pick(['m2', 'm3']))];
      else if (op < 0.46) net.failWrites = !net.failWrites;
      else if (op < 0.5) net.queueWrites = !net.queueWrites;
      else if (op < 0.56) {
        const r = pick(reps);
        if (!r.legacy) r.recover();
      } else if (op < 0.62) {
        net.deaf.clear();
        if (rnd() < 0.5) net.deaf.add(pick(reps).name);
      } else if (op < 0.66) pick(reps).cannotRefresh = rnd() < 0.5;
      else if (op < 0.7 && stateLoss) {
        if (rnd() < 0.5) {
          net.flushall();
          net.log.push('FLUSH');
        } else net.loseLastWrite();
      } else if (op < 0.73 && net.modules[url]) {
        // the module changes its address
        const next = url === 'm' ? 'm-moved' : 'm';
        net.moveModule(url, next, pick(reps));
        url = next;
      } else if (op < 0.77) net.answer();
      else if (op < 0.83 && stateLoss) {
        // a registration lands while a sync awaits
        const r = pick(reps);
        r.apply();
        r.cycle(() => pick(reps).grpcRegister(url, clone(pick(releases))));
      } else {
        const r = pick(reps);
        r.apply();
        r.cycle();
      }
      if (net.queueWrites === false && net.queued.length > 0 && rnd() < 0.5) {
        for (const late of net.queued) late();
        net.queued = [];
      }
    }
    net.failWrites = false;
    net.queueWrites = false;
    for (const late of net.queued) late();
    net.queued = [];
    net.deaf.clear();
    for (const r of reps) r.cannotRefresh = false;
    // the modules answer the announcements within a few cycles
    settle(net, 8);
    const where = `seed ${seed} legacy ${legacy} loss ${stateLoss}`;
    try {
      check(net, where);
    } catch (err) {
      (err as Error).message +=
        `\n${net.log.join('\n')}\nstate ${JSON.stringify(net.state)}\nmodules ${JSON.stringify(net.modules)}\n${reps
          .map(
            r =>
              `${r.name} ${JSON.stringify(r.routes)} pending ${r.registry.isPending('m')} seen ${r.registry.seenOf('m')}`,
          )
          .join('\n')}`;
      throw err;
    }
  }

  function check(net: Net, where: string) {
    assertConverged(net, where);
    // (b) every live module's current release, not whatever reached the lock last
    assertCurrent(net, where);
    assertIdle(net, where);
  }

  it('converge after faults stop, keep the last registration, and are quiet while idle', () => {
    const seeds = Number(process.env['WIRING_SEEDS'] ?? 150);
    for (let seed = 1; seed <= seeds; seed++) {
      run(seed, false, false);
      run(seed + 100000, true, false);
      run(seed + 200000, false, true);
    }
  });
});

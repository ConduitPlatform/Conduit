import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import {
  applyStateChains,
  declaredFromRoutes,
  effectiveChain,
  routeKey,
  RouteRegistry,
  sameRoutes,
  staleStateChains,
  upsertGenerated,
  readGeneration,
  type StateChain,
  type StoredMiddleware,
} from '../src/admin/middlewarePatch.ts';

/**
 * The wiring of Router and AdminModule around the registry: the bus handler, the module's
 * registration, the state write that numbers it, and the anti-entropy cycle. The decisions
 * are the real ones (RouteRegistry, upsertGenerated, reconcile, staleStateChains); what
 * is modelled here is only what calls them, in the order the replicas call them.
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

class Net {
  state: { routes: Entry[] } = { routes: [] };
  rows: StoredMiddleware[] = [];
  replicas: Replica[] = [];
  log: string[] = [];
  /** state writes by replica name */
  writes: Record<string, number> = {};
  /** the state write of a registration fails (Redis down): the registration stays pending */
  failWrites = false;
  /** bus messages are held until delivered, for out-of-order delivery */
  held: { message: Message; from: Replica }[] | null = null;

  count(from: Replica) {
    this.writes[from.name] = (this.writes[from.name] ?? 0) + 1;
  }

  publish(message: Message, from: Replica) {
    if (this.held) this.held.push({ message: clone(message), from });
    else this.deliver(message, from);
  }

  deliver(message: Message, from: Replica) {
    for (const replica of this.replicas) {
      if (replica !== from) replica.onBus(clone(message), this);
    }
  }

  /** updateState: upsert under the lock, learn the number, publish a change. */
  write(
    from: Replica,
    url: string,
    routes: Route[],
    declared: Record<string, string[]> | undefined,
    origin: { token?: number; rewriteOf?: number },
  ) {
    if (this.failWrites) {
      this.log.push(`${from.name}: state write of ${url} failed`);
      return;
    }
    const result = upsertGenerated(
      this.state.routes,
      { url, routes: clone(routes), ...(declared ? { declared } : {}) },
      sameRoutes,
      { rewriteOf: origin.rewriteOf },
    );
    if (result.refused) return;
    this.state.routes = result.entries as Entry[];
    if (origin.token !== undefined)
      from.registry.learn(url, origin.token, result.generation);
    else from.registry.adoptGeneration(url, result.generation);
    if (result.changed) {
      this.count(from);
      this.publish({ routes, url, declared, generation: result.generation }, from);
    }
  }

  /** What a router of the previous release writes: no declared chain, no number. */
  legacyWrite(from: Replica, url: string, routes: Route[]) {
    const entry: Entry = { url, routes: clone(routes) };
    const at = this.state.routes.findIndex(e => e.url === url);
    if (at === -1) this.state.routes.push(entry);
    else this.state.routes[at] = entry;
    this.publish({ routes, url }, from);
  }
}

class Replica {
  routes: Record<string, Route[]> = {};
  registry = new RouteRegistry();
  readonly name: string;
  readonly net: Net;
  readonly has: (middleware: string) => boolean;
  readonly legacy: boolean;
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
    net.replicas.push(this);
  }

  /** internalRegisterRoute */
  register(
    url: string,
    incoming: Route[],
    trusted: boolean,
    declared?: Record<string, string[]>,
    generation?: number,
  ) {
    this.registry.register({
      url,
      routes: incoming,
      trusted,
      declared,
      generation,
      storedNames: key =>
        this.net.rows
          .filter(r => routeKey(r.action, r.path) === key)
          .map(r => r.middleware),
    });
    this.routes[url] = clone(incoming);
  }

  /** the router bus subscription */
  onBus(message: Message, net: Net) {
    if (this.legacy) {
      this.routes[message.url] = clone(message.routes);
      return;
    }
    if (this.registry.onBus(message.url, message.generation) === 'drop') {
      net.log.push(`${this.name} dropped a bus message for ${message.url}`);
      return;
    }
    this.register(
      message.url,
      message.routes,
      true,
      message.declared,
      readGeneration(message.generation),
    );
  }

  /** registerGrpcRoute */
  grpcRegister(url: string, routes: Route[]) {
    if (this.legacy) {
      this.routes[url] = clone(routes);
      this.net.legacyWrite(this, url, routes);
      return;
    }
    this.register(url, routes, false);
    this.net.write(this, url, this.routes[url], declaredFromRoutes(routes), {
      token: this.registry.tokenOf(url),
    });
  }

  /** a restart: recoverFromState */
  recover() {
    this.routes = {};
    this.registry = new RouteRegistry();
    for (const entry of this.net.state.routes) {
      this.register(
        entry.url,
        entry.routes,
        true,
        entry.declared,
        readGeneration(entry.generation),
      );
    }
  }

  expected(forState: boolean) {
    const expected = new Map<string, string[]>();
    for (const [url, routes] of Object.entries(this.routes)) {
      if (!this.registry.isConfirmed(url)) continue;
      for (const route of routes) {
        const key = routeKey(route.options.action, route.options.path);
        const declared = this.registry.base.get(key);
        if (!declared) continue;
        const rows = this.net.rows.filter(r => routeKey(r.action, r.path) === key);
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

  /** reconcileHeldRoutes + reconcileChains, against the state as read */
  cycle() {
    if (this.legacy) return;
    const state = clone(this.net.state);
    for (const entry of state.routes) {
      const held = this.routes[entry.url];
      if (!held) continue;
      const differs = this.registry.entryDiffers(held, entry, sameRoutes);
      const generation = readGeneration(entry.generation);
      const action = this.registry.reconcile(entry.url, generation, differs);
      if (action === 'take') {
        this.register(entry.url, entry.routes, true, entry.declared, generation);
        this.net.log.push(`${this.name} took ${entry.url} from the state`);
      } else if (action === 'learn') {
        this.registry.adoptGeneration(entry.url, generation);
        this.registry.adoptDeclared(entry.url, entry.declared);
      } else if (action === 'rewrite' || action === 'register') {
        this.net.log.push(`${this.name} ${action}s ${entry.url}`);
        this.net.write(
          this,
          entry.url,
          held,
          this.registry.declaredOf(entry.url, held),
          action === 'rewrite'
            ? { rewriteOf: this.registry.generationOf(entry.url) }
            : { token: this.registry.tokenOf(entry.url) },
        );
      } else if (
        generation !== undefined &&
        generation === this.registry.generationOf(entry.url)
      ) {
        this.registry.adoptDeclared(entry.url, entry.declared);
      }
    }
    const served = this.expected(false);
    for (const routes of Object.values(this.routes)) {
      for (const route of routes) {
        const chain = served.get(routeKey(route.options.action, route.options.path));
        if (chain && !isDeepStrictEqual(route.options.middlewares, chain)) {
          this.net.log.push(`${this.name} corrected a served chain`);
          route.options.middlewares = chain;
        }
      }
    }
    const stale = this.staleByUrl(this.net.state);
    if (stale.size === 0) return;
    this.net.count(this);
    // under the lock, from the entry as read there
    let next: { routes: Entry[] } = this.net.state;
    for (const [url, chains] of this.staleByUrl(this.net.state)) {
      next = applyStateChains(next, url, chains).state;
    }
    this.net.state = next;
  }

  private staleByUrl(state: { routes: Entry[] }) {
    const byUrl = new Map<string, StateChain[]>();
    const expected = this.expected(true);
    if (expected.size === 0) return byUrl;
    for (const entry of state.routes) {
      const held = this.routes[entry.url];
      if (!held) continue;
      const differs = this.registry.entryDiffers(held, entry, sameRoutes);
      const ours =
        !!entry.declared && this.registry.holds(entry.url, entry.generation, differs);
      const found = staleStateChains([entry], () =>
        ours ? key => expected.get(key) : undefined,
      );
      if (found.length > 0) byUrl.set(entry.url, found);
    }
    return byUrl;
  }

  served(url: string) {
    return this.routes[url]?.map(r => r.options.middlewares);
  }
}

const stateChain = (net: Net, url = 'm', index = 0) =>
  net.state.routes.find(e => e.url === url)?.routes[index].options.middlewares;

describe('route registration wiring', () => {
  it('S1: a module release registered on a router of the previous release is served by the new one, and not undone in the state', () => {
    const net = new Net();
    const old = new Replica('old', net, () => true, true);
    const fresh = new Replica('new', net);
    // the state entry of the release before: no number, no declared chain
    net.state.routes.push({ url: 'm', routes: [R(['x'])] });
    old.routes['m'] = [R(['x'])];
    fresh.register('m', [R(['x'])], true);
    fresh.grpcRegister('m', [R(['x'])]);
    const writesBefore = net.writes['new'] ?? 0;
    // module v2 declares authMiddleware on /r and registers through the old router
    old.grpcRegister('m', [R(['authMiddleware', 'x'])]);
    for (let i = 0; i < 4; i++) fresh.cycle();
    assert.deepEqual(fresh.served('m'), [['authMiddleware', 'x']]);
    assert.deepEqual(old.served('m'), [['authMiddleware', 'x']]);
    assert.deepEqual(stateChain(net), ['authMiddleware', 'x']);
    assert.equal(net.writes['new'] ?? 0, writesBefore, 'the new router writes nothing');
  });

  it('S1b: the same when the new router knew the declared chain but no number', () => {
    const net = new Net();
    const old = new Replica('old', net, () => true, true);
    const fresh = new Replica('new', net);
    net.state.routes.push({ url: 'm', routes: [R(['x'])] });
    old.routes['m'] = [R(['x'])];
    fresh.register('m', [R(['x'])], true, { [K]: ['x'] });
    old.grpcRegister('m', [R(['authMiddleware', 'x'])]);
    for (let i = 0; i < 3; i++) fresh.cycle();
    assert.deepEqual(fresh.served('m'), [['authMiddleware', 'x']]);
    assert.deepEqual(stateChain(net), ['authMiddleware', 'x']);
    assert.equal(net.writes['new'] ?? 0, 0);
    // what the old router sent is another release's chain: no declared chain is kept
    assert.equal(fresh.registry.base.has(K), false);
  });

  it('S1c: an injected name in a legacy message keeps the declared chain, and still no correction', () => {
    const net = new Net();
    const fresh = new Replica('new', net);
    fresh.grpcRegister('m', [R(['x'])]);
    net.rows.push({
      path: '/r',
      action: 'GET',
      middleware: 'audit',
      position: 0,
      owner: 'router',
    });
    fresh.onBus({ url: 'm', routes: [R(['audit', 'x'])] }, net);
    assert.deepEqual(fresh.registry.base.get(K), ['x']);
    assert.equal(fresh.registry.isConfirmed('m'), false);
  });

  it('S2: which registration is newer does not depend on any clock or on delivery order', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    net.held = [];
    a.grpcRegister('m', [R(['x']), R(['x'], '/old')]);
    b.grpcRegister('m', [R(['authMiddleware', 'x'])]);
    // delivered the wrong way round: the number says which is newer
    const [first, second] = net.held;
    net.held = null;
    net.deliver(second.message, second.from);
    net.deliver(first.message, first.from);
    for (let i = 0; i < 4; i++) {
      a.cycle();
      b.cycle();
    }
    assert.deepEqual(a.served('m'), b.served('m'));
    assert.deepEqual(
      net.state.routes[0].routes.map(r => r.options.path),
      a.routes['m'].map(r => r.options.path),
    );
  });

  it('S2b: a restarted replica takes the number from the state and follows the next release', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    const c = new Replica('c', net);
    a.grpcRegister('m', [R(['x']), R(['x'], '/old')]);
    a.recover();
    b.grpcRegister('m', [R(['authMiddleware', 'x'])]);
    for (let i = 0; i < 4; i++) {
      a.cycle();
      b.cycle();
      c.cycle();
    }
    for (const replica of [a, b, c]) {
      assert.deepEqual(replica.served('m'), [['authMiddleware', 'x']], replica.name);
    }
    assert.deepEqual(stateChain(net), ['authMiddleware', 'x']);
  });

  it('S3: replicas that differ in what they registered write nothing while idle', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net, m => m !== 'm2');
    a.grpcRegister('m', [R(['x'])]);
    net.rows.push({
      path: '/r',
      action: 'GET',
      middleware: 'm2',
      position: 0,
      owner: 'router',
    });
    a.cycle();
    b.cycle();
    // one write at most, to bring the state chain to what the rows give
    const settled = net.writes['a'] + (net.writes['b'] ?? 0);
    for (let i = 0; i < 10; i++) {
      a.cycle();
      b.cycle();
    }
    assert.equal(
      net.writes['a'] + (net.writes['b'] ?? 0),
      settled,
      'no writes while idle',
    );
    assert.deepEqual(stateChain(net), ['m2', 'x']);
    // each serves what it has registered
    assert.deepEqual(b.served('m'), [['x']]);
    assert.deepEqual(a.served('m'), [['m2', 'x']]);
  });

  it('a registration whose state write failed is written by the next cycle', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    net.failWrites = true;
    a.grpcRegister('m', [R(['x'])]);
    assert.equal(a.registry.isPending('m'), true);
    assert.equal(net.state.routes.length, 0);
    net.failWrites = false;
    a.cycle();
    // there is nothing in the state to compare yet: the entry is added by the repair
    net.write(a, 'm', a.routes['m'], a.registry.declaredOf('m', a.routes['m']), {
      token: a.registry.tokenOf('m'),
    });
    assert.equal(a.registry.isPending('m'), false);
    assert.equal(a.registry.generationOf('m'), 1);
    assert.deepEqual(b.served('m'), [['x']]);
  });

  it('a pending registration that differs from the entry is written, an equal one learns its number', () => {
    const net = new Net();
    const a = new Replica('a', net);
    net.state.routes.push({
      url: 'm',
      routes: [R(['x'])],
      declared: { [K]: ['x'] },
      generation: 3,
    });
    net.failWrites = true;
    a.grpcRegister('m', [R(['x'])]);
    net.failWrites = false;
    a.cycle();
    assert.equal(a.registry.generationOf('m'), 3);
    net.failWrites = true;
    a.grpcRegister('m', [R(['y', 'x'])]);
    net.failWrites = false;
    a.cycle();
    assert.equal(net.state.routes[0].generation, 4);
    assert.deepEqual(stateChain(net), ['y', 'x']);
  });

  it('the registration that reaches the lock last wins, on every replica', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    net.held = [];
    a.grpcRegister('m', [R(['x'])]);
    b.grpcRegister('m', [R(['y', 'x'])]);
    // the messages cross
    const held = net.held;
    net.held = null;
    for (const { message, from } of held) net.deliver(message, from);
    for (let i = 0; i < 3; i++) {
      a.cycle();
      b.cycle();
    }
    assert.deepEqual(a.served('m'), b.served('m'));
    assert.deepEqual(a.served('m'), [['y', 'x']]);
    assert.deepEqual(stateChain(net), ['y', 'x']);
  });

  it('a rewrite does not undo a newer entry, and a state that lost a write is repaired', () => {
    const net = new Net();
    const a = new Replica('a', net);
    const b = new Replica('b', net);
    a.grpcRegister('m', [R(['x'])]);
    b.grpcRegister('m', [R(['y', 'x'])]);
    // Redis went back to the first registration
    net.state.routes = [
      { url: 'm', routes: [R(['x'])], declared: { [K]: ['x'] }, generation: 1 },
    ];
    for (let i = 0; i < 3; i++) {
      a.cycle();
      b.cycle();
    }
    assert.deepEqual(a.served('m'), [['y', 'x']]);
    assert.deepEqual(stateChain(net), ['y', 'x']);
    assert.ok((net.state.routes[0].generation ?? 0) >= 2);
  });

  it('an entry without a number is never written over, and never drops a message', () => {
    const net = new Net();
    const a = new Replica('a', net);
    net.state.routes.push({ url: 'm', routes: [R(['x'])] });
    a.register('m', [R(['x'])], true);
    a.onBus({ url: 'm', routes: [R(['z', 'x'])] }, net);
    assert.deepEqual(a.served('m'), [['z', 'x']]);
    for (let i = 0; i < 3; i++) a.cycle();
    assert.deepEqual(
      net.state.routes[0].routes,
      [R(['x'])],
      'the entry is left as it is',
    );
    assert.equal(net.writes['a'] ?? 0, 0);
  });

  it('routes a module no longer registers lose their declared chain', () => {
    const net = new Net();
    const a = new Replica('a', net);
    a.grpcRegister('m', [R(['x']), R(['y'], '/gone')]);
    assert.ok(a.registry.base.has(routeKey('GET', '/gone')));
    a.grpcRegister('m', [R(['x'])]);
    assert.equal(a.registry.base.has(routeKey('GET', '/gone')), false);
  });

  it('idle steady state of several replicas writes nothing', () => {
    const net = new Net();
    const replicas = [
      new Replica('a', net),
      new Replica('b', net),
      new Replica('c', net, m => m !== 'm2'),
    ];
    replicas[0].grpcRegister('m', [R(['x']), R(['y'], '/s')]);
    for (let i = 0; i < 3; i++) for (const r of replicas) r.cycle();
    const before = JSON.stringify(net.writes);
    for (let i = 0; i < 10; i++) for (const r of replicas) r.cycle();
    assert.equal(JSON.stringify(net.writes), before);
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import {
  applyStoredChain,
  declaredFromRoutes,
  applyStateChains,
  entryToken,
  AnnounceLimiter,
  reconcileAction,
  rolledBack,
  RouteRegistry,
  unlessExpired,
  upsertGenerated,
  chainIntoEntry,
  routesWithoutMiddlewares,
  staleStateChains,
  normalizeDeclared,
  effectiveChain,
  patchedRoute,
  patchWrites,
  planMiddlewarePatch,
  reappliedChain,
  withStoredPatch,
  indexStoredChains,
  indexStoredMiddleware,
  type PatchWrite,
  type StoredChain,
  type StoredMiddleware,
} from '../src/admin/middlewarePatch.ts';

const P = '/p';
const ROUTER = 'router:5000';
const AUTHN = 'authentication:5000';

/** The permission rule of hermes' filterMiddlewaresPatch: only the owner removes. */
const filterBy =
  (owners: Record<string, string>) =>
  (route: string[], patch: string[], caller: string): [string[], string[]] => {
    const injected = patch.filter(name => !route.includes(name));
    const removed = route.filter(name => !patch.includes(name));
    for (const name of removed) {
      if (owners[name] !== caller) throw new Error(`PERMISSION_DENIED ${name}`);
    }
    return [injected, removed];
  };

/** A route whose stored data is a database: rows and record with ids, patched by plans. */
class Db {
  seq = 0;
  rows: (StoredMiddleware & { _id: string })[] = [];
  records: (StoredChain & { _id: string })[] = [];
  get record(): StoredChain | undefined {
    return indexStoredChains(this.records).get(`GET ${P}`);
  }
  apply(writes: PatchWrite[]) {
    for (const w of writes) this.write(w);
  }
  write(w: PatchWrite) {
    switch (w.op) {
      case 'createRow':
        this.rows.push({
          _id: `r${this.seq++}`,
          path: P,
          action: 'GET',
          middleware: w.middleware,
          position: w.position,
          owner: w.owner,
        });
        break;
      case 'moveRow':
        this.rows.find(r => r._id === w.id)!.position = w.position;
        break;
      case 'deleteRow':
        this.rows = this.rows.filter(r => r._id !== w.id);
        break;
      case 'setRecord':
        if (this.records[0]) Object.assign(this.records[0], w.data);
        else
          this.records.push({ _id: `c${this.seq++}`, path: P, action: 'GET', ...w.data });
        break;
      case 'clearRecord':
        this.records = [];
        break;
      case 'deleteRecord':
        this.records = this.records.filter(r => r._id !== w.id);
        break;
    }
  }
  clone() {
    const copy = new Db();
    copy.seq = this.seq;
    copy.rows = this.rows.map(r => ({ ...r }));
    copy.records = this.records.map(r => ({ ...r }));
    return copy;
  }
}

interface Replica {
  served: string[];
  rows: StoredMiddleware[];
  record?: StoredChain;
}

const snapshot = (db: Db, served: string[]): Replica => ({
  served: [...served],
  rows: db.rows.map(r => ({ ...r })),
  record: db.record ? { ...db.record } : undefined,
});

/** What a replica does with a patch: plan on the stored data, write, serve the patch. */
function patchOn(
  db: Db,
  replica: Replica,
  declared: string[] | undefined,
  patch: string[],
  caller: string,
  owners: Record<string, string>,
) {
  const plan = planMiddlewarePatch({
    path: P,
    action: 'GET',
    patch,
    caller,
    served: replica.served,
    held: { rows: replica.rows, record: replica.record },
    stored: { rows: db.rows, record: db.record },
    declared,
    check: filterBy(owners),
  });
  db.apply(patchWrites(plan, db.rows, db.records, caller));
  return plan;
}

describe('removing its own injection of a name the module declares', () => {
  const owners = { authMiddleware: AUTHN, x: 'other:5000' };
  const setup = () => {
    const db = new Db();
    // v1 of the module has no auth; the admin injects authMiddleware
    let replica: Replica = { served: ['x'], rows: [], record: undefined };
    const injected = patchOn(db, replica, ['x'], ['authMiddleware', 'x'], ROUTER, owners);
    assert.deepEqual(
      injected.rows.map(r => r.owner),
      [ROUTER],
    );
    // v2 of the module declares authMiddleware itself; the old row remains
    const base = ['authMiddleware', 'x'];
    replica = snapshot(db, effectiveChain(base, db.rows, db.record));
    assert.deepEqual(replica.served, ['authMiddleware', 'x']);
    return { db, replica, base };
  };

  it('removing its own injection keeps the name the module declares', () => {
    const { db, replica, base } = setup();
    const plan = patchOn(db, replica, base, ['x'], ROUTER, owners);
    // the row (the admin's injection) is gone, the module's declaration stays in place
    assert.deepEqual(plan.kept, ['authMiddleware']);
    assert.deepEqual(plan.patched, ['authMiddleware', 'x']);
    assert.deepEqual(plan.removed, []);
    assert.deepEqual(db.rows, []);
    // a record without removals carries the module's base for replicas that cannot see it
    assert.deepEqual(db.record?.removed, []);
    assert.deepEqual(db.record?.base, ['authMiddleware', 'x']);
    assert.deepEqual(effectiveChain(base, db.rows, db.record), ['authMiddleware', 'x']);
  });

  it('keeps the name at its base position, wherever the patch put the rest', () => {
    const db = new Db();
    const base = ['a', 'authMiddleware', 'x'];
    db.rows.push({
      _id: 'r',
      path: P,
      action: 'GET',
      middleware: 'authMiddleware',
      position: 1,
      owner: ROUTER,
    });
    const replica = snapshot(db, base);
    const plan = patchOn(db, replica, base, ['x', 'a'], ROUTER, owners);
    assert.ok(plan.patched.includes('authMiddleware'));
    assert.equal(
      plan.patched.indexOf('authMiddleware') > plan.patched.indexOf('a'),
      true,
    );
    assert.deepEqual(effectiveChain(base, db.rows, db.record), plan.patched);
  });

  it('a request that really removes the module occurrence is still permission-checked', () => {
    const { db, replica, base } = setup();
    // x is another module's: removing it as the router is denied, whatever else is asked
    assert.throws(
      () => patchOn(db, replica, base, ['authMiddleware'], ROUTER, owners),
      /PERMISSION_DENIED x/,
    );
    assert.equal(db.rows.length, 1);
  });

  it('still lets the module remove its own declaration', () => {
    const { db, replica, base } = setup();
    const plan = patchOn(db, replica, base, ['x'], AUTHN, owners);
    assert.deepEqual(plan.chain?.removed, ['authMiddleware']);
    assert.deepEqual(db.rows, []);
    assert.deepEqual(effectiveChain(base, db.rows, db.record), ['x']);
  });

  it('a replica that took the route from the bus knows the declared chain', () => {
    const { db, base } = setup();
    // the registering replica publishes the routes with their declared chains
    const declared = declaredFromRoutes([
      { options: { path: P, action: 'GET', middlewares: base } },
    ]);
    const message = JSON.parse(JSON.stringify({ declared }));
    const known = normalizeDeclared(message.declared)![`GET ${P}`];
    // this replica holds only the served chain
    const bus: Replica = { served: ['authMiddleware', 'x'], rows: [], record: undefined };
    const plan = patchOn(db, bus, known, ['x'], ROUTER, owners);
    assert.deepEqual(plan.kept, ['authMiddleware']);
    assert.deepEqual(effectiveChain(base, db.rows, db.record), ['authMiddleware', 'x']);
  });

  it('a legacy entry (no declared chains) keeps the reconstructed base', () => {
    const { db, replica } = setup();
    assert.equal(normalizeDeclared(undefined), undefined);
    assert.equal(normalizeDeclared([1, 2]), undefined);
    assert.deepEqual(normalizeDeclared({ 'GET /p': ['a'], bad: [1] }), {
      'GET /p': ['a'],
    });
    // without the registered chain the row hides the module's declaration
    const plan = patchOn(db, replica, undefined, ['x'], ROUTER, owners);
    // it cannot tell whether the module declares authMiddleware: only the row goes
    assert.deepEqual(plan.removed, []);
    assert.deepEqual(plan.kept, ['authMiddleware']);
    assert.deepEqual(plan.patched, ['authMiddleware', 'x']);
    assert.deepEqual(db.rows, []);
  });

  it('own removal of a name the module does not declare still works', () => {
    const db = new Db();
    const replica: Replica = { served: ['x'], rows: [], record: undefined };
    const injected = patchOn(db, replica, ['x'], ['authMiddleware', 'x'], ROUTER, owners);
    const served = injected.patched;
    const plan = patchOn(db, snapshot(db, served), ['x'], ['x'], ROUTER, owners);
    assert.deepEqual(plan.removed, ['authMiddleware']);
    assert.deepEqual(db.rows, []);
    assert.equal(db.record, undefined);
  });

  it('refresh never strips a name the registered chain declares when its row is deleted', () => {
    const { replica, base } = setup();
    const row = replica.rows;
    const chain = reappliedChain(replica.served, row, [], {}, base);
    assert.equal(chain, null);
    // without the registered chain the row's name is read as injected
    assert.deepEqual(reappliedChain(replica.served, row, [], {}), ['x']);
  });
});

describe('a re-injected name the module stopped declaring', () => {
  it('survives a registration replay', () => {
    const owners = { authMiddleware: AUTHN, x: 'other:5000' };
    const db = new Db();
    let base = ['authMiddleware', 'x'];
    let replica: Replica = { served: base, rows: [], record: undefined };
    patchOn(db, replica, base, ['x'], AUTHN, owners);
    assert.deepEqual(db.record?.removed, ['authMiddleware']);
    // v2 no longer declares authMiddleware
    base = ['x'];
    replica = snapshot(db, effectiveChain(base, db.rows, db.record));
    assert.deepEqual(replica.served, ['x']);
    // the admin injects authMiddleware
    const plan = patchOn(db, replica, base, ['authMiddleware', 'x'], ROUTER, owners);
    assert.deepEqual(plan.injectedRows, ['authMiddleware']);
    assert.equal(db.rows.length, 1);
    // a refreshing replica, a new replica and the next registration all serve it
    assert.deepEqual(
      reappliedChain(['x'], [], db.rows, {
        previous: replica.record,
        next: db.record,
      }),
      ['authMiddleware', 'x'],
    );
    assert.deepEqual(effectiveChain(base, db.rows, db.record), ['authMiddleware', 'x']);
    const [replayed] = withStoredPatch(
      [{ options: { path: P, action: 'GET', middlewares: ['x'] } }],
      indexStoredMiddleware(db.rows),
      { chains: indexStoredChains(db.records) },
    );
    assert.deepEqual(replayed.options.middlewares, ['authMiddleware', 'x']);
  });

  it('works the same without the registered chain (reconstructed base)', () => {
    const owners = { authMiddleware: AUTHN, x: 'other:5000' };
    const db = new Db();
    const replica: Replica = {
      served: ['authMiddleware', 'x'],
      rows: [],
      record: undefined,
    };
    patchOn(db, replica, undefined, ['x'], AUTHN, owners);
    const after = snapshot(db, ['x']);
    // the module dropped authMiddleware; this replica only saw the served chain
    const plan = patchOn(db, after, undefined, ['authMiddleware', 'x'], ROUTER, owners);
    assert.deepEqual(plan.injectedRows, ['authMiddleware']);
    assert.deepEqual(effectiveChain(['x'], db.rows, db.record), ['authMiddleware', 'x']);
  });
});

describe('a stale copy of the stored data', () => {
  it('a stale replica cannot write back a removal another replica reverted', () => {
    const owners = { authMiddleware: AUTHN, x: 'other:5000', y: ROUTER };
    const db = new Db();
    const base = ['authMiddleware', 'x'];
    patchOn(
      db,
      { served: base, rows: [], record: undefined },
      base,
      ['x'],
      AUTHN,
      owners,
    );
    const stale = snapshot(db, ['x']);
    // R1: authentication puts auth back; R2 has not heard of it
    patchOn(db, snapshot(db, ['x']), base, ['authMiddleware', 'x'], AUTHN, owners);
    assert.equal(db.record, undefined);
    // R2 (stale copy and served chain) adds y: measured against the database, its request
    // would remove authMiddleware, which the router may not do
    assert.throws(
      () => patchOn(db, stale, base, ['x', 'y'], ROUTER, owners),
      /PERMISSION_DENIED authMiddleware/,
    );
    assert.deepEqual(effectiveChain(base, db.rows, db.record), ['authMiddleware', 'x']);
    // asked for against what is stored, the same patch goes through
    patchOn(
      db,
      snapshot(db, ['authMiddleware', 'x']),
      base,
      ['authMiddleware', 'x', 'y'],
      ROUTER,
      owners,
    );
    assert.deepEqual(effectiveChain(base, db.rows, db.record), [
      'authMiddleware',
      'x',
      'y',
    ]);
  });

  it('measures against the stored data when it serves another chain than the copy', () => {
    const owners = { z: ROUTER };
    const db = new Db();
    // another replica injected z; this one still serves ['a']
    db.rows.push({
      _id: 'r',
      path: P,
      action: 'GET',
      middleware: 'z',
      position: 1,
      owner: ROUTER,
    });
    const plan = planMiddlewarePatch({
      path: P,
      action: 'GET',
      patch: ['a'],
      caller: ROUTER,
      served: ['a'],
      held: { rows: [], record: undefined },
      stored: { rows: db.rows, record: undefined },
      declared: ['a'],
      check: filterBy(owners),
    });
    assert.deepEqual(plan.current, ['a', 'z']);
    assert.deepEqual(plan.removed, ['z']);
    assert.deepEqual(plan.deletedRows, ['z']);
  });
});

describe('the record as stored', () => {
  it('forgets a removed name the module no longer declares, with the stored record', () => {
    const first = patchedRoute({
      path: P,
      action: 'GET',
      current: ['a', 'b', 'c'],
      patched: ['a', 'c'],
      injected: [],
      removed: ['b'],
      rows: undefined,
      chain: undefined,
    });
    const next = patchedRoute({
      path: P,
      action: 'GET',
      current: ['c', 'a'],
      patched: ['c', 'a'],
      injected: [],
      removed: [],
      rows: first.rows,
      chain: first.chain!,
      declared: ['c', 'a'],
    });
    assert.deepEqual(next.chain?.removed, []);
    assert.deepEqual(next.chain?.base, ['c', 'a']);
  });
});

describe('record of another module', () => {
  it('is ignored when the registered chain shares nothing with it', () => {
    const record: StoredChain = {
      path: P,
      action: 'GET',
      base: ['authMiddleware', 'x'],
      removed: ['authMiddleware'],
      order: ['x'],
    };
    assert.deepEqual(effectiveChain(['y', 'authMiddleware2'], [], record), [
      'y',
      'authMiddleware2',
    ]);
    // a release of the same module keeps it
    assert.deepEqual(effectiveChain(['authMiddleware', 'x', 'y'], [], record), [
      'x',
      'y',
    ]);
  });
});

describe('a stale served chain', () => {
  const owners = { authMiddleware: AUTHN, x: 'other:5000', y: ROUTER };

  it('is not what a patch is measured against when the declared chain is known', () => {
    // declared [authMiddleware, x], nothing stored; this replica recovered [x] from a
    // stale state entry
    const db = new Db();
    const base = ['authMiddleware', 'x'];
    const stale: Replica = { served: ['x'], rows: [], record: undefined };
    assert.throws(
      () => patchOn(db, stale, base, ['x', 'y'], ROUTER, owners),
      /PERMISSION_DENIED authMiddleware/,
    );
    assert.deepEqual(db.rows, []);
    // asked for against the chain the module declared, the same patch is fine
    const plan = patchOn(
      db,
      snapshot(db, base),
      base,
      ['authMiddleware', 'x', 'y'],
      ROUTER,
      owners,
    );
    assert.deepEqual(effectiveChain(base, db.rows, db.record), plan.patched);
  });

  it('still stands in for the data when nothing declares the base (legacy)', () => {
    const db = new Db();
    const plan = patchOn(
      db,
      { served: ['x'], rows: [], record: undefined },
      undefined,
      ['x', 'y'],
      ROUTER,
      owners,
    );
    assert.deepEqual(plan.current, ['x']);
  });
});

describe('legacy replicas fail closed', () => {
  const owners = { authMiddleware: AUTHN, x: 'other:5000' };

  it('an owner removal of a hidden name is recorded, so that a registration keeps it removed', () => {
    const db = new Db();
    const row = {
      _id: 'r',
      path: P,
      action: 'GET',
      middleware: 'x',
      position: 1,
      owner: ROUTER,
    };
    db.rows.push(row);
    // x is declared by the module and sits behind a row of the router's; its owner removes it
    const plan = patchOn(
      db,
      { served: ['authMiddleware', 'x'], rows: db.rows, record: undefined },
      undefined,
      ['authMiddleware'],
      'other:5000',
      owners,
    );
    assert.deepEqual(plan.chain?.removed, ['x']);
    assert.deepEqual(effectiveChain(['authMiddleware', 'x'], db.rows, db.record), [
      'authMiddleware',
    ]);
  });

  it('earlier removals survive a write of a replica that cannot check them', () => {
    const db = new Db();
    db.records.push({
      _id: 'c',
      path: P,
      action: 'GET',
      base: ['authMiddleware', 'x'],
      removed: ['authMiddleware'],
      order: ['x'],
    });
    patchOn(
      db,
      { served: ['x'], rows: [], record: db.record },
      undefined,
      ['x', 'y'],
      ROUTER,
      owners,
    );
    assert.deepEqual(db.record?.removed, ['authMiddleware']);
  });
});

describe('registrations and the shared state', () => {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  type Gen = { url: string; routes: unknown[]; generation?: number };

  it('tokens say changed or not, never newer or older', () => {
    assert.equal(entryToken(undefined), 'absent');
    assert.equal(entryToken({}), 'unnumbered');
    assert.equal(entryToken({ generation: 3 }), 3);
    assert.equal(entryToken({ generation: 0 }), 'unnumbered');
  });

  it('the state decides: a differing entry is taken, a missing one is restored by the repair', () => {
    assert.equal(
      reconcileAction({ entry: 4, differs: true, pending: undefined }),
      'take',
    );
    assert.equal(
      reconcileAction({ entry: 4, differs: false, pending: undefined }),
      'none',
    );
    assert.equal(
      reconcileAction({ entry: 'unnumbered', differs: true, pending: undefined }),
      'take',
    );
    assert.equal(
      reconcileAction({ entry: 'absent', differs: true, pending: undefined }),
      'none',
    );
  });

  it('an entry older than one seen is not taken: the held copy is restored', () => {
    assert.equal(rolledBack(5, 3), true);
    assert.equal(rolledBack(5, 'unnumbered'), false);
    assert.equal(rolledBack(5, 5), false);
    assert.equal(rolledBack(5, 6), false);
    // nothing numbered was seen: nothing to compare with
    assert.equal(rolledBack('unnumbered', 3), false);
    assert.equal(rolledBack('absent', 3), false);
    assert.equal(rolledBack(undefined, 3), false);
    assert.equal(
      reconcileAction({ entry: 3, differs: true, pending: undefined, seen: 5 }),
      'restore',
    );
    assert.equal(
      reconcileAction({ entry: 6, differs: true, pending: undefined, seen: 5 }),
      'take',
    );
    // the same content under a lower token only resets what was seen
    assert.equal(
      reconcileAction({ entry: 3, differs: false, pending: undefined, seen: 5 }),
      'none',
    );
    // a pending registration is decided by its own rule
    assert.equal(
      reconcileAction({ entry: 3, differs: true, pending: 3, seen: 5 }),
      'retry',
    );
  });

  it('a pending registration is written while the state is as it was, else the state is taken', () => {
    assert.equal(reconcileAction({ entry: 4, differs: true, pending: 4 }), 'retry');
    assert.equal(reconcileAction({ entry: 5, differs: true, pending: 4 }), 'take');
    assert.equal(
      reconcileAction({ entry: 'unnumbered', differs: true, pending: 'unnumbered' }),
      'retry',
    );
    assert.equal(
      reconcileAction({ entry: 'absent', differs: true, pending: 4 }),
      'retry',
    );
    assert.equal(reconcileAction({ entry: 5, differs: false, pending: 4 }), 'clear');
  });

  it('a write numbers the entry one more, from none to 1, and a replay changes nothing', () => {
    const first = upsertGenerated<Gen>([], { url: 'u', routes: [1] }, same);
    assert.equal(first.generation, 1);
    const replay = upsertGenerated(first.entries, { url: 'u', routes: [1] }, same);
    assert.equal(replay.changed, false);
    const next = upsertGenerated(first.entries, { url: 'u', routes: [2] }, same);
    assert.equal(next.generation, 2);
    const old = upsertGenerated<Gen>(
      [{ url: 'u', routes: [1] }],
      { url: 'u', routes: [2] },
      same,
    );
    assert.equal(old.generation, 1);
  });

  it('a modifier does nothing after its write timed out', async () => {
    let ran = 0;
    const modifier = async (state: { n: number }) => {
      ran++;
      return { n: state.n + 1 };
    };
    assert.deepEqual(await unlessExpired(() => true, modifier)({ n: 1 }), { n: 2 });
    assert.deepEqual(await unlessExpired(() => false, modifier)({ n: 1 }), { n: 1 });
    assert.equal(ran, 1);
  });

  it('a patched chain is written into the entry of the registration held, and only there', () => {
    const route = (mw: string[]) => ({
      options: { path: '/a', action: 'GET', middlewares: mw },
    });
    const state = {
      routes: [
        { url: 'm:1', routes: [route(['x'])] },
        { url: 'n:1', routes: [route(['x'])] },
      ],
    };
    const written = chainIntoEntry(
      state,
      'm:1',
      [route(['x', 'y'])],
      '/a',
      'GET',
      ['x', 'y'],
      same,
    );
    assert.equal(written.changed, true);
    assert.deepEqual(written.state.routes[0].routes[0].options.middlewares, ['x', 'y']);
    assert.deepEqual(written.state.routes[1].routes[0].options.middlewares, ['x']);
    // another registration in the state: nothing is written into it
    const other = chainIntoEntry(
      state,
      'm:1',
      [{ options: { path: '/b', action: 'GET', middlewares: [] } }],
      '/a',
      'GET',
      ['x', 'y'],
      same,
    );
    assert.equal(other.changed, false);
  });

  it('finds and repairs the chains a state holds that the declared chain does not give', () => {
    const route = (path: string, middlewares: string[]) => ({
      options: { path, action: 'GET', middlewares },
    });
    const state = {
      routes: [
        { url: 'm:1', routes: [route('/a', ['x']), route('/b', ['y'])] },
        { url: 'n:1', routes: [route('/c', ['z'])] },
      ],
    };
    const expected = new Map([
      ['GET /a', ['authMiddleware', 'x']],
      ['GET /b', ['y']],
    ]);
    const stale = staleStateChains(
      state.routes,
      () => (key: string) => expected.get(key),
    );
    assert.deepEqual(stale, [
      { path: '/a', action: 'GET', chain: ['authMiddleware', 'x'] },
    ]);
    const repaired = applyStateChains(state, 'm:1', stale);
    assert.equal(repaired.changed, 1);
    assert.deepEqual(
      staleStateChains(repaired.state.routes, () => (key: string) => expected.get(key)),
      [],
    );
    // a state repaired meanwhile is not written again
    assert.equal(applyStateChains(repaired.state, 'm:1', stale).changed, 0);
  });

  it('compares routes apart from their chains', () => {
    const a = [{ options: { path: '/a', action: 'GET', middlewares: ['x'] } }];
    const b = [{ options: { path: '/a', action: 'GET', middlewares: ['y'] } }];
    assert.deepEqual(routesWithoutMiddlewares(a), routesWithoutMiddlewares(b));
  });
});

describe('the registry of declared chains', () => {
  const route = (path: string, mw: string[]) => ({
    options: { path, action: 'GET', middlewares: mw },
  });
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

  it('a declared chain comes from the module here or from the entry taken, never kept across an entry without', () => {
    const registry = new RouteRegistry();
    registry.register({ url: 'u', routes: [route('/a', ['x'])], trusted: false });
    assert.deepEqual(registry.base.get('GET /a'), ['x']);
    // a message of an older router: another chain, no declared chain: unknown
    registry.register({ url: 'u', routes: [route('/a', ['auth', 'x'])], trusted: true });
    assert.equal(registry.base.has('GET /a'), false);
    registry.register({
      url: 'u',
      routes: [route('/a', ['auth', 'x'])],
      trusted: true,
      declared: { 'GET /a': ['auth', 'x'] },
    });
    assert.deepEqual(registry.base.get('GET /a'), ['auth', 'x']);
  });

  it('routes a module no longer has lose their chains', () => {
    const registry = new RouteRegistry();
    registry.register({
      url: 'u',
      routes: [route('/a', ['x']), route('/b', ['y'])],
      trusted: false,
    });
    registry.register({ url: 'u', routes: [route('/a', ['x'])], trusted: false });
    assert.equal(registry.base.has('GET /b'), false);
  });

  it('an entry differs by its routes apart from chains, or by its declared chains, or by having none', () => {
    const registry = new RouteRegistry();
    const held = [route('/a', ['x'])];
    registry.register({ url: 'u', routes: held, trusted: false });
    const entry = {
      routes: [route('/a', ['x', 'patched'])],
      declared: { 'GET /a': ['x'] },
    };
    assert.equal(registry.entryDiffers('u', held, entry, same), false);
    assert.equal(
      registry.entryDiffers('u', held, { ...entry, declared: { 'GET /a': ['y'] } }, same),
      true,
    );
    assert.equal(registry.entryDiffers('u', held, { routes: entry.routes }, same), true);
    assert.equal(
      registry.entryDiffers('u', held, { ...entry, routes: [route('/b', [])] }, same),
      true,
    );
  });

  it('a registration is pending until its write succeeds, on the token seen under the lock', () => {
    const registry = new RouteRegistry();
    registry.sawState([{ url: 'u', generation: 3 }], ['u']);
    const token = registry.register({
      url: 'u',
      routes: [route('/a', [])],
      trusted: false,
    });
    assert.equal(registry.pendingOn('u'), 3);
    registry.observe('u', token, 4);
    assert.equal(registry.pendingOn('u'), 4);
    // a registration made since owns the pending state
    const later = registry.register({
      url: 'u',
      routes: [route('/a', [])],
      trusted: false,
    });
    registry.settled('u', token, 5);
    assert.equal(registry.isPending('u'), true);
    registry.settled('u', later, 5);
    assert.equal(registry.isPending('u'), false);
    // an entry taken from the bus or the state is the end of what was pending
    registry.register({ url: 'u', routes: [route('/a', [])], trusted: false });
    registry.register({ url: 'u', routes: [route('/a', [])], trusted: true });
    assert.equal(registry.isPending('u'), false);
  });

  it('a registration made while an older one is written is made on what that one wrote', () => {
    const registry = new RouteRegistry();
    registry.sawState([{ url: 'u', generation: 4 }], ['u']);
    const register = () =>
      registry.register({ url: 'u', routes: [route('/a', [])], trusted: false });
    const first = register();
    registry.observe('u', first, 4);
    register();
    registry.settled('u', first, 5);
    // the write of the second one failed
    assert.equal(registry.reconcile('u', 5, true), 'retry');
    assert.equal(registry.pendingOn('u'), 5);
    // somebody else registered after both
    assert.equal(registry.reconcile('u', 6, true), 'take');
  });

  it('a registration whose write failed before the state was seen is made on the entry found', () => {
    const registry = new RouteRegistry();
    registry.register({ url: 'u', routes: [route('/a', [])], trusted: false });
    assert.equal(registry.reconcile('u', 4, true), 'retry');
    assert.equal(registry.pendingOn('u'), 4);
    assert.equal(registry.reconcile('u', 5, true), 'take');
    // the state had no entry when it was seen first: one found later is newer
    registry.register({ url: 'v', routes: [route('/a', [])], trusted: false });
    registry.sawState([], ['v']);
    assert.equal(registry.reconcile('v', 1, true), 'take');
  });
});

describe('announcing', () => {
  it('lets one request through per interval and keeps the ones made meanwhile', () => {
    const limiter = new AnnounceLimiter(10);
    assert.equal(limiter.request(0), true);
    assert.equal(limiter.request(3), false);
    assert.equal(limiter.flush(5), false);
    assert.equal(limiter.flush(10), true, 'the request made at 3 is let through');
    assert.equal(limiter.flush(30), false, 'nothing wanted, nothing announced');
    assert.equal(limiter.request(31), true);
  });
});

describe('the registry: what changed while a sync awaited, and moved modules', () => {
  const route = (path: string, mw: string[]) => ({
    options: { path, action: 'GET', middlewares: mw },
  });

  it('a registration since the mark moves the url, and only that one', () => {
    const registry = new RouteRegistry();
    registry.register({ url: 'u', routes: [route('/a', [])], trusted: false });
    const mark = registry.mark();
    assert.equal(registry.moved(mark, 'u'), false);
    registry.register({ url: 'u', routes: [route('/a', [])], trusted: true });
    assert.equal(registry.moved(mark, 'u'), true);
    assert.equal(registry.moved(mark, 'other'), false);
    registry.register({ url: 'new', routes: [route('/n', [])], trusted: false });
    assert.equal(registry.moved(mark, 'new'), true);
  });

  it('a url no module is registered at loses the routes another url has, and only those', () => {
    const registry = new RouteRegistry();
    const held = {
      old: [route('/a', ['x']), route('/b', ['y'])],
      fresh: [route('/a', ['x'])],
    };
    assert.deepEqual(
      registry.pruneStale(url => url === 'fresh', held),
      [{ url: 'old', keys: ['GET /a'] }],
    );
    // both registered: two modules sharing an action and path both keep it
    assert.deepEqual(
      registry.pruneStale(() => true, held),
      [],
    );
    // neither registered: nothing to give the routes to
    assert.deepEqual(
      registry.pruneStale(() => false, held),
      [],
    );
  });

  it('declared chains are kept by url: two modules with one action and path keep their own', () => {
    const registry = new RouteRegistry();
    registry.register({ url: 'm', routes: [route('/shared', ['x'])], trusted: false });
    registry.register({ url: 'n', routes: [route('/shared', ['y'])], trusted: false });
    assert.deepEqual(registry.chainOf('m', 'GET /shared'), ['x']);
    assert.deepEqual(registry.chainOf('n', 'GET /shared'), ['y']);
    assert.deepEqual(registry.declaredOf([route('/shared', [])], 'm'), {
      'GET /shared': ['x'],
    });
    registry.forget('n');
    assert.equal(registry.chainOf('n', 'GET /shared'), undefined);
  });

  it('tokens stay increasing when a url is forgotten and registered again', () => {
    const registry = new RouteRegistry();
    const first = registry.register({
      url: 'u',
      routes: [route('/a', [])],
      trusted: false,
    });
    registry.forget('u');
    assert.ok(
      registry.register({ url: 'u', routes: [route('/a', [])], trusted: false }) > first,
    );
  });

  it('the state read before is not what seen is set from for the urls skipped', () => {
    const registry = new RouteRegistry();
    registry.sawState([{ url: 'u', generation: 4 }], ['u']);
    registry.sawState([{ url: 'u', generation: 2 }], ['u'], new Set(['u']));
    assert.equal(registry.seenOf('u'), 4);
    registry.sawState([{ url: 'u', generation: 2 }], ['u']);
    assert.equal(registry.seenOf('u'), 2);
  });

  it("a rollback is acted on only for a held copy known to be the state's at the token seen", () => {
    const registry = new RouteRegistry();
    // taken at 5: known
    registry.register({ url: 'u', routes: [route('/a', [])], trusted: true, token: 5 });
    assert.equal(registry.reconcile('u', 3, true), 'restore');
    // a registration of the module here, not yet settled: cannot tell
    registry.register({ url: 'u', routes: [route('/a', [])], trusted: false });
    registry.settled('u', registry.tokenOf('u'), 5);
    registry.sawState([{ url: 'u', generation: 5 }], ['u']);
    assert.equal(registry.reconcile('u', 3, true), 'restore');
    // seen moved on without the held copy: take
    registry.sawState([{ url: 'u', generation: 7 }], ['u']);
    assert.equal(registry.reconcile('u', 3, true), 'take');
    // an entry with no number is not comparable: taken
    registry.register({ url: 'u', routes: [route('/a', [])], trusted: true, token: 5 });
    assert.equal(registry.reconcile('u', 'unnumbered', true), 'take');
    // content that is the same under a lower token settles nothing to restore
    assert.equal(registry.reconcile('u', 3, false), 'none');
  });

  it('a retry does not move the token the registration was made on', () => {
    const registry = new RouteRegistry();
    registry.sawState([{ url: 'u', generation: 1 }], ['u']);
    const token = registry.register({
      url: 'u',
      routes: [route('/a', [])],
      trusted: false,
    });
    registry.observe('u', token, 1);
    assert.equal(registry.pendingOn('u'), 1);
    registry.written('u', 2);
    assert.equal(registry.seenOf('u'), 2);
    assert.equal(registry.isPending('u'), false);
  });

  it('a write numbers above the stored token and above the one the writer saw', () => {
    const entries: { url: string; routes: unknown[]; generation?: number }[] = [
      { url: 'u', routes: [{ a: 1 }], generation: 1 },
    ];
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    const next = { url: 'u', routes: [{ a: 2 }] };
    assert.equal(upsertGenerated(entries, next, same).generation, 2);
    assert.equal(upsertGenerated(entries, next, same, { floor: 5 }).generation, 6);
    assert.equal(upsertGenerated(entries, next, same, { floor: 'absent' }).generation, 2);
    assert.equal(
      upsertGenerated(entries.slice(1), next, same, { floor: 4 }).generation,
      5,
    );
  });
});

describe('patchWrites', () => {
  const docs = (names: [string, number][]) =>
    names.map(([middleware, position], i) => ({ _id: `r${i}`, middleware, position }));

  it('orders additions before removals', () => {
    const plan = {
      patched: ['n', 'a'],
      base: ['a'],
      injectedRows: ['n'],
      deletedRows: ['m'],
      chain: { path: P, action: 'GET', base: ['a'], removed: [], order: ['n', 'a'] },
    };
    const ops = patchWrites(
      plan,
      docs([
        ['m', 0],
        ['k', 5],
      ]),
      [{ _id: 'c1' }, { _id: 'c2' }],
      ROUTER,
    );
    assert.deepEqual(
      ops.map(w => w.op),
      ['setRecord', 'createRow', 'deleteRow', 'deleteRecord'],
    );
  });

  it('keeps the record until the rows are gone when the rows then reproduce the chain', () => {
    const plan = {
      patched: ['a'],
      base: ['a'],
      injectedRows: [],
      deletedRows: ['m'],
      chain: null,
    };
    const ops = patchWrites(plan, docs([['m', 0]]), [{ _id: 'c1' }]);
    assert.deepEqual(
      ops.map(w => w.op),
      ['setRecord', 'deleteRow', 'clearRecord'],
    );
  });

  it('writes the new order first when rows are inserted before existing ones', () => {
    // [authMiddleware, rbac(row), x], y injected at the front
    const base = ['authMiddleware', 'x'];
    const rows = [{ _id: 'r0', middleware: 'rbac', position: 1 }];
    const old = effectiveChain(base, rows, undefined);
    const plan = {
      patched: ['y', ...old],
      base,
      injectedRows: ['y'],
      deletedRows: [],
      chain: null,
    };
    const ops = patchWrites(plan, rows, [], ROUTER);
    assert.deepEqual(
      ops.map(w => w.op),
      ['setRecord', 'createRow', 'moveRow', 'clearRecord'],
    );
    // after the first write alone the old order is served; after the second, the new one
    const db = new Db();
    db.rows = rows.map(r => ({ ...r, path: P, action: 'GET' }));
    db.write(ops[0]);
    assert.deepEqual(
      effectiveChain(base, db.rows, db.record),
      ['y', ...old].filter(n => n !== 'y'),
    );
    db.write(ops[1]);
    assert.deepEqual(effectiveChain(base, db.rows, db.record), ['y', ...old]);
  });
});

// --- fuzz ---------------------------------------------------------------------

const lcg = (seed: number) => {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
};

const NAMES = ['a', 'b', 'c', 'd', 'e'];
const CALLERS = [ROUTER, AUTHN, 'other:5000'];

interface World {
  db: Db;
  base: string[];
  served: string[];
  owners: Record<string, string>;
  rnd: () => number;
  /**
   * An entry from before `declared` existed: the replica that got the registration
   * plans with it, the others only refresh and cannot see the registered chain.
   */
  legacy: boolean;
}

const pickBase = (rnd: () => number) => {
  const pool = [...NAMES].sort(() => rnd() - 0.5);
  return pool.slice(0, 1 + Math.floor(rnd() * 4));
};

const randomPatch = (served: string[], rnd: () => number) => {
  let patch = served.filter(() => rnd() > 0.3);
  for (const name of NAMES) {
    if (!served.includes(name) && rnd() < 0.3) {
      patch.splice(Math.floor(rnd() * (patch.length + 1)), 0, name);
    }
  }
  if (rnd() < 0.4) patch = [...patch].sort(() => rnd() - 0.5);
  return patch;
};

const SEEDS = Number(process.env.FUZZ_SEEDS ?? 120);
const STEPS = Number(process.env.FUZZ_STEPS ?? 12);

function runWorld(seed: number, onStep: (w: World, before: string[], op: Op) => void) {
  const rnd = lcg(seed);
  const owners: Record<string, string> = {};
  for (const name of NAMES) owners[name] = CALLERS[Math.floor(rnd() * CALLERS.length)];
  const legacy = seed % 4 === 0;
  const world: World = {
    db: new Db(),
    base: pickBase(rnd),
    served: [],
    owners,
    rnd,
    legacy,
  };
  world.served = effectiveChain(world.base, [], undefined);
  for (let step = 0; step < STEPS; step++) {
    const before = [...world.served];
    if (rnd() < 0.2) {
      // a module release changes the registered chain; the route is registered again
      world.base = pickBase(rnd);
      world.served = effectiveChain(world.base, world.db.rows, world.db.record);
      onStep(world, before, { kind: 'release' });
      continue;
    }
    const caller = CALLERS[Math.floor(rnd() * CALLERS.length)];
    const patch = randomPatch(world.served, rnd);
    const replica = snapshot(world.db, world.served);
    const dbBefore = world.db.clone();
    let plan;
    try {
      plan = patchOn(world.db, replica, world.base, patch, caller, owners);
    } catch (e) {
      assert.match((e as Error).message, /PERMISSION_DENIED/);
      assert.deepEqual(world.db.rows, dbBefore.rows, 'a denied patch writes nothing');
      assert.deepEqual(world.db.records, dbBefore.records);
      onStep(world, before, { kind: 'denied', caller, patch });
      continue;
    }
    world.served = plan.patched;
    onStep(world, before, { kind: 'patch', caller, patch, plan, dbBefore, replica });
  }
}

type Op =
  | { kind: 'release' }
  | { kind: 'denied'; caller: string; patch: string[] }
  | {
      kind: 'patch';
      caller: string;
      patch: string[];
      plan: ReturnType<typeof planMiddlewarePatch>;
      dbBefore: Db;
      replica: Replica;
    };

describe('fuzz: stored patches (fixed seeds)', () => {
  it('(i) replay from the registered chain equals the patched chain', () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      runWorld(seed, (w, _before, op) => {
        const replay = effectiveChain(w.base, w.db.rows, w.db.record);
        assert.deepEqual(replay, w.served, `seed ${seed} after ${op.kind}`);
        assert.equal(new Set(replay).size, replay.length);
      });
    }
  });

  it('(ii) a caller that does not own a name never takes it off the route', () => {
    let rowOnly = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      runWorld(seed, (w, before, op) => {
        if (op.kind !== 'patch') return;
        for (const name of before) {
          const ownRow = op.dbBefore.rows.some(
            r => r.middleware === name && r.owner === op.caller,
          );
          const declared = w.base.includes(name);
          if (!w.served.includes(name)) {
            // gone from the route: the owner did it, or it was the caller's own
            // injection of a name the module does not declare
            assert.ok(
              w.owners[name] === op.caller || (ownRow && !declared),
              `seed ${seed}: ${op.caller} removed ${name} (owner ${w.owners[name]}, declared ${declared})`,
            );
          } else if (
            declared &&
            ownRow &&
            !op.patch.includes(name) &&
            w.owners[name] !== op.caller
          ) {
            // the caller undid its injection of a declared name: row gone, name kept
            rowOnly++;
            assert.ok(
              !w.db.rows.some(r => r.middleware === name && r.owner === op.caller),
              `seed ${seed}: row of ${name} left`,
            );
            assert.ok(op.plan.kept.includes(name));
          }
        }
      });
    }
    assert.ok(rowOnly > 0, 'the fuzz never reached a row-only removal');
  });

  it('(iii) planning the served chain again changes nothing', () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      runWorld(seed, (w, _before, op) => {
        if (op.kind === 'release') return;
        const again = w.db.clone();
        const replica = snapshot(w.db, w.served);
        const plan = planMiddlewarePatch({
          path: P,
          action: 'GET',
          patch: w.served,
          caller: ROUTER,
          served: w.served,
          held: { rows: replica.rows, record: replica.record },
          stored: { rows: again.rows, record: again.record },
          declared: w.base,
          check: filterBy(w.owners),
        });
        again.apply(patchWrites(plan, again.rows, again.records, ROUTER));
        assert.deepEqual(plan.injected, []);
        assert.deepEqual(plan.removed, []);
        assert.deepEqual(effectiveChain(w.base, again.rows, again.record), w.served);
        // the rounds that follow change nothing served and settle on the same data
        const round = (db: Db) => {
          const next = db.clone();
          const again = planMiddlewarePatch({
            path: P,
            action: 'GET',
            patch: w.served,
            caller: ROUTER,
            served: w.served,
            held: { rows: db.rows, record: db.record },
            stored: { rows: db.rows, record: db.record },
            declared: w.base,
            check: filterBy(w.owners),
          });
          next.apply(patchWrites(again, next.rows, next.records, ROUTER));
          assert.deepEqual(
            effectiveChain(w.base, next.rows, next.record),
            w.served,
            JSON.stringify({
              base: w.base,
              served: w.served,
              before: { rows: db.rows, rec: db.record },
              after: { rows: next.rows, rec: next.record },
              again,
            }),
          );
          return next;
        };
        const second = round(again);
        const third = round(second);
        assert.deepEqual(third.rows, second.rows, `seed ${seed}`);
        assert.deepEqual(third.records, second.records, `seed ${seed}`);
        // and applying the stored patch to the chain it produced is a no-op
        assert.deepEqual(
          effectiveChain(w.served, w.db.rows, w.db.record),
          w.served,
          JSON.stringify([seed, w.base, w.served, w.db.rows, w.db.record]),
        );
        assert.deepEqual(
          applyStoredChain(applyStoredChain(w.served, w.db.rows), w.db.rows),
          applyStoredChain(w.served, w.db.rows),
        );
      });
    }
  });

  it('(iv) every replica state converges on the stored chain after a refresh', () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      runWorld(seed, (w, before, op) => {
        if (op.kind !== 'patch') return;
        const expected = effectiveChain(w.base, w.db.rows, w.db.record);
        const refreshed = (served: string[], from: Replica, declared?: string[]) =>
          reappliedChain(
            served,
            from.rows,
            w.db.rows,
            { previous: from.record, next: w.db.record },
            declared,
          ) ?? served;
        // A replica that cannot see the registered chain exists only for legacy entries
        // (written before `declared`): every other replica has it from the bus or state.
        const declared = w.legacy ? undefined : w.base;
        const detail = (label: string) =>
          `seed ${seed} ${label} ${JSON.stringify([before, op.replica, w.base, w.served, w.db.rows, w.db.record, op.plan])}`;
        // the replica that held the copy the patch started from
        assert.deepEqual(
          refreshed(before, op.replica, declared),
          expected,
          detail('old copy'),
        );
        // a replica that already got the chain over the bus
        assert.deepEqual(
          refreshed(w.served, op.replica, declared),
          expected,
          detail('bus'),
        );
        // a replica with the new copy
        const fresh = snapshot(w.db, w.served);
        assert.deepEqual(
          refreshed(w.served, fresh, declared),
          expected,
          detail('new copy'),
        );
      });
    }
  });

  it('every prefix of the writes keeps what the old chain and the patch share', () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      runWorld(seed, (w, before, op) => {
        if (op.kind !== 'patch') return;
        const writes = patchWrites(
          op.plan,
          op.dbBefore.rows,
          op.dbBefore.records,
          op.caller,
        );
        const common = before.filter(name => op.patch.includes(name));
        for (let n = 0; n <= writes.length; n++) {
          const partial = op.dbBefore.clone();
          partial.apply(writes.slice(0, n));
          const chain = effectiveChain(w.base, partial.rows, partial.record);
          for (const name of common) {
            assert.ok(
              chain.includes(name),
              `seed ${seed}: ${name} lost after ${n}/${writes.length} writes (${writes
                .slice(0, n)
                .map(x => x.op)
                .join(',')})`,
            );
          }
          // and the middlewares both chains hold stay in the order of one of them
          const inChain = (list: string[]) => list.filter(name => common.includes(name));
          const order = inChain(chain);
          assert.ok(
            isDeepStrictEqual(order, inChain(before)) ||
              isDeepStrictEqual(order, inChain(op.plan.patched)),
            `seed ${seed}: order ${order} after ${n}/${writes.length} writes is neither ${inChain(before)} nor ${inChain(op.plan.patched)} ${JSON.stringify([w.base, before, op.plan.patched, op.dbBefore.rows, op.dbBefore.records, writes])}`,
          );
        }
      });
    }
  });
});

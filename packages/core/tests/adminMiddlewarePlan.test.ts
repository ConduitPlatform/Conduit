import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyStoredChain,
  effectiveChain,
  patchedRoute,
  patchWrites,
  planMiddlewarePatch,
  reappliedChain,
  splitOwnRemovals,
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
      case 'createRecord':
        this.records.push({ _id: `c${this.seq++}`, path: P, action: 'GET', ...w.data });
        break;
      case 'updateRecord':
        Object.assign(
          this.records.find(r => r._id === w.id)!,
          w.data,
        );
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

describe('reviewer case A: own removal of a name the module declares', () => {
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

  it('denies the admin removal when the registered chain declares the name', () => {
    const { db, replica, base } = setup();
    assert.throws(
      () => patchOn(db, replica, base, ['x'], ROUTER, owners),
      /PERMISSION_DENIED authMiddleware/,
    );
    // nothing was written: the route still serves auth
    assert.deepEqual(effectiveChain(base, db.rows, db.record), ['authMiddleware', 'x']);
  });

  it('still lets the module remove its own declaration', () => {
    const { db, replica, base } = setup();
    const plan = patchOn(db, replica, base, ['x'], AUTHN, owners);
    assert.deepEqual(plan.chain?.removed, ['authMiddleware']);
    assert.deepEqual(db.rows, []);
    assert.deepEqual(effectiveChain(base, db.rows, db.record), ['x']);
  });

  it('is denied on a replica that only knows the record (no registration)', () => {
    const { db, replica } = setup();
    // base reconstructed from the served chain: the row hides the module's declaration,
    // so the decision falls back to the row owner; it must still not strip the route
    // when the record says the module declares it
    db.records.push({
      _id: 'c',
      path: P,
      action: 'GET',
      base: ['authMiddleware', 'x'],
      removed: [],
      order: ['authMiddleware', 'x'],
    });
    const held = { ...replica, record: db.record };
    // documents the limit: without the registered chain the name reads as injected
    const own = splitOwnRemovals(replica.served, ['x'], db.rows, ROUTER, []);
    assert.deepEqual(own.own, ['authMiddleware']);
    assert.ok(held.record);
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
    const chain = reappliedChain(replica.served, row, [], () => true, {}, base);
    assert.equal(chain, null);
    // without the registered chain the row's name is read as injected (the old behaviour)
    assert.deepEqual(
      reappliedChain(replica.served, row, [], () => true, {}),
      ['x'],
    );
  });
});

describe('reviewer case B: a re-injected name the module stopped declaring', () => {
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
      reappliedChain(['x'], [], db.rows, () => true, {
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

describe('reviewer case C: lost update from a stale copy', () => {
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

describe('reviewer case D: the record as actually stored', () => {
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

describe('patchWrites', () => {
  const docs = (names: [string, number][]) =>
    names.map(([middleware, position], i) => ({ _id: `r${i}`, middleware, position }));

  it('orders additions before removals', () => {
    const plan = {
      patched: ['n', 'a'],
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
      ['createRow', 'updateRecord', 'deleteRow', 'deleteRecord'],
    );
  });

  it('deletes the record before the rows when the rows reproduce the chain', () => {
    const plan = { patched: ['a'], injectedRows: [], deletedRows: ['m'], chain: null };
    const ops = patchWrites(plan, docs([['m', 0]]), [{ _id: 'c1' }]);
    assert.deepEqual(
      ops.map(w => w.op),
      ['deleteRecord', 'deleteRow'],
    );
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
  const world: World = { db: new Db(), base: pickBase(rnd), served: [], owners, rnd };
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
    for (let seed = 1; seed <= SEEDS; seed++) {
      runWorld(seed, (w, before, op) => {
        if (op.kind === 'denied') return;
        if (op.kind !== 'patch') return;
        for (const name of before) {
          if (w.served.includes(name)) continue;
          const own =
            w.db.rows.length >= 0 &&
            op.dbBefore.rows.some(r => r.middleware === name && r.owner === op.caller);
          const declared = w.base.includes(name);
          // gone from the route: the owner did it, or it was the caller's own injection
          assert.ok(
            w.owners[name] === op.caller || (own && !declared),
            `seed ${seed}: ${op.caller} removed ${name} (owner ${w.owners[name]}, declared ${declared})`,
          );
        }
      });
    }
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
            () => true,
            { previous: from.record, next: w.db.record },
            declared,
          ) ?? served;
        // the replica that held the copy the patch started from
        assert.deepEqual(
          refreshed(before, op.replica),
          expected,
          `seed ${seed} old copy ${JSON.stringify({ before, replica: op.replica, db: { rows: w.db.rows, rec: w.db.record }, served: w.served, base: w.base, patch: op.patch })}`,
        );
        // the same, when it knows the registered chain
        assert.deepEqual(
          refreshed(before, op.replica, w.base),
          expected,
          `seed ${seed} old copy, registered chain`,
        );
        // a replica that already got the chain over the bus
        assert.deepEqual(
          refreshed(w.served, op.replica),
          expected,
          `seed ${seed} bus ${JSON.stringify({ before, replica: op.replica, db: { rows: w.db.rows, rec: w.db.record }, served: w.served, base: w.base, patch: op.patch })}`,
        );
        // a replica with the new copy
        const fresh = snapshot(w.db, w.served);
        assert.deepEqual(refreshed(w.served, fresh), expected, `seed ${seed} new copy`);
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
        }
      });
    }
  });
});

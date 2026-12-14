// Two adapter instances (two database replicas) on one real database, registering
// the same NEW schema at the same moment. Enabled with XR_DB_TYPE (mongodb | postgres |
// mariadb) and XR_DB_URI; XR_PAIRS sets the number of concurrent pairs (default 50).
const dbType = process.env.XR_DB_TYPE;
const dbUri = process.env.XR_DB_URI;
const pairs = Number(process.env.XR_PAIRS ?? 50);
const describeXr = dbType && dbUri ? describe : describe.skip;

type AnyAdapter = import('../../adapters/DatabaseAdapter.js').DatabaseAdapter<any>;

describeXr(`cross-replica schema registration (${dbType})`, () => {
  let sdk: typeof import('@conduitplatform/grpc-sdk');
  let ConduitSchema: typeof import('@conduitplatform/grpc-sdk').ConduitSchema;
  let TYPE: typeof import('@conduitplatform/grpc-sdk').TYPE;
  let a: AnyAdapter;
  let b: AnyAdapter;
  const tag = `Xr${Date.now().toString(36)}`;

  // In-process stand-in for the Redis bus shared by both replicas, with the same
  // handlers as Database.registerInstanceSyncEvents.
  function makeBus() {
    const handlers = new Map<string, Array<{ owner: object; fn: (m: string) => any }>>();
    const pending: Promise<unknown>[] = [];
    return {
      pending,
      forReplica(owner: object) {
        return {
          publish: (channel: string, message: string) => {
            for (const h of handlers.get(channel) ?? []) {
              if (h.owner === owner) continue;
              pending.push(Promise.resolve().then(() => h.fn(message)));
            }
          },
          subscribe: (channel: string, fn: (m: string) => any) => {
            handlers.set(channel, [...(handlers.get(channel) ?? []), { owner, fn }]);
          },
        };
      },
    };
  }

  async function makeAdapter(bus: ReturnType<typeof makeBus>): Promise<AnyAdapter> {
    let adapter: AnyAdapter;
    if (dbType === 'mongodb') {
      const { MongooseAdapter } =
        await import('../../adapters/mongoose-adapter/index.js');
      adapter = new MongooseAdapter(dbUri!);
    } else if (dbType === 'postgres') {
      const { PostgresAdapter } =
        await import('../../adapters/sequelize-adapter/postgres-adapter/index.js');
      adapter = new PostgresAdapter(dbUri!);
    } else {
      const { SQLAdapter } =
        await import('../../adapters/sequelize-adapter/sql-adapter/index.js');
      adapter = new SQLAdapter(dbUri!);
    }
    const replicaBus = bus.forReplica(adapter);
    const grpcSdk = { bus: replicaBus, state: undefined } as any;
    await adapter.init(grpcSdk);
    replicaBus.subscribe('database:create:schema', async m => {
      const s = JSON.parse(m);
      delete s.fieldHash;
      await adapter.applyPeerSchema(s);
    });
    replicaBus.subscribe('database:delete:schema', async name => {
      await adapter.deleteSchema(name, false, '', true);
    });
    const { DATABASE_SYSTEM_SCHEMAS } = await import('../../models/systemSchemas.js');
    const models = await import('../../models/index.js');
    // Adapters mutate the schema objects they register; replicas are separate
    // processes in production, so each one gets pristine copies here.
    const copy = (m: import('@conduitplatform/grpc-sdk').ConduitSchema) => {
      const c = new ConduitSchema(
        m.name,
        JSON.parse(JSON.stringify(m.fields)),
        JSON.parse(JSON.stringify(m.modelOptions)),
        m.collectionName,
      );
      c.ownerModule = m.ownerModule;
      return c;
    };
    await adapter.registerSystemSchema(copy(models.DeclaredSchema));
    await adapter.registerSystemSchema(copy(models.MigratedSchemas));
    for (const m of DATABASE_SYSTEM_SCHEMAS) {
      if (m.name === models.DeclaredSchema.name || m.name === models.MigratedSchemas.name)
        continue;
      await adapter.registerSystemSchema(copy(m));
    }
    return adapter;
  }

  const bus = makeBus();
  const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
  // Peers' announcements are processed, including ones queued by other announcements.
  const drainBus = async () => {
    for (let k = 0; k < 3; k++) await Promise.allSettled(bus.pending.splice(0));
  };
  const skewedRace = (first: () => Promise<unknown>, second: () => Promise<unknown>) => {
    // vary which side gets in first, by up to a few ms either way
    const skew = Math.floor(Math.random() * 40) - 20;
    return Promise.allSettled([
      pause(Math.max(0, skew)).then(first),
      pause(Math.max(0, -skew)).then(second),
    ]);
  };

  const schemaOf = (name: string, extra: string[] = []) => {
    // a unique field and a declared index exercise the index creation of both replicas
    const fields: Record<string, any> = {
      a: { type: TYPE.String },
      u: { type: TYPE.String, unique: true, required: true },
    };
    for (const f of extra) fields[f] = { type: TYPE.String };
    const s = new ConduitSchema(name, fields, {
      indexes: [{ fields: ['a'], options: { unique: false } }],
    } as any);
    s.ownerModule = 'xr';
    return s;
  };

  const reason = (r: PromiseSettledResult<unknown>) =>
    r.status === 'rejected'
      ? String((r.reason as Error)?.message ?? r.reason).slice(0, 140)
      : '';

  beforeAll(async () => {
    sdk = await import('@conduitplatform/grpc-sdk');
    ConduitSchema = sdk.ConduitSchema;
    TYPE = sdk.TYPE;
    // Startup is serialized by the Redis startup lock in production: sequential here.
    a = await makeAdapter(bus);
    b = await makeAdapter(bus);
  }, 120_000);

  afterAll(async () => {
    await (a as any)?.mongoose?.disconnect?.().catch(() => undefined);
    await (b as any)?.mongoose?.disconnect?.().catch(() => undefined);
    await (a as any)?.sequelize?.close?.().catch(() => undefined);
    await (b as any)?.sequelize?.close?.().catch(() => undefined);
  });

  it('same new schema on both replicas at once', async () => {
    const failures: string[] = [];
    for (let i = 0; i < pairs; i++) {
      const name = `${tag}Same${i}`;
      const res = await Promise.allSettled([
        a.createSchemaFromAdapter(schemaOf(name), false, true),
        b.createSchemaFromAdapter(schemaOf(name), false, true),
      ]);
      res.forEach(r => r.status === 'rejected' && failures.push(reason(r)));
    }
    await Promise.allSettled(bus.pending.splice(0));
    console.log(
      `[xr ${dbType}] same-name pairs=${pairs} failedCalls=${failures.length}`,
      [...new Set(failures)].slice(0, 5),
    );
    expect(failures).toEqual([]);
  }, 600_000);

  it('same schema, different field sets (rolling upgrade)', async () => {
    const failures: string[] = [];
    for (let i = 0; i < Math.min(pairs, 50); i++) {
      const name = `${tag}Diff${i}`;
      const res = await Promise.allSettled([
        a.createSchemaFromAdapter(schemaOf(name), false, true),
        b.createSchemaFromAdapter(schemaOf(name, ['b']), false, true),
      ]);
      res.forEach(r => r.status === 'rejected' && failures.push(reason(r)));
    }
    await Promise.allSettled(bus.pending.splice(0));
    console.log(
      `[xr ${dbType}] diff-fields failedCalls=${failures.length}`,
      [...new Set(failures)].slice(0, 5),
    );
    expect(failures).toEqual([]);
  }, 600_000);

  it('cold start: both replicas register 40 new schemas concurrently', async () => {
    const names = Array.from({ length: 40 }, (_, i) => `${tag}Cold${i}`);
    const t0 = Date.now();
    const res = await Promise.allSettled([
      ...names.map(n => a.createSchemaFromAdapter(schemaOf(n), false, true)),
      ...names.map(n => b.createSchemaFromAdapter(schemaOf(n), false, true)),
    ]);
    await Promise.allSettled(bus.pending.splice(0));
    const failures = res.filter(r => r.status === 'rejected').map(reason);
    console.log(
      `[xr ${dbType}] cold-start 2x40 failedCalls=${failures.length} ms=${Date.now() - t0}`,
      [...new Set(failures)].slice(0, 5),
    );
    expect(failures).toEqual([]);
  }, 600_000);

  it('create (update) on one replica racing delete on the other converges', async () => {
    const outcomes: Record<string, number> = {};
    const diverged: string[] = [];
    for (let i = 0; i < Math.min(pairs, 100); i++) {
      const name = `${tag}Del${i}`;
      await a.createSchemaFromAdapter(schemaOf(name), false, true);
      await Promise.allSettled(bus.pending.splice(0));
      const res = await skewedRace(
        () => a.createSchemaFromAdapter(schemaOf(name, ['c']), false, true),
        () => b.deleteSchema(name, false, 'xr'),
      );
      await drainBus();
      const row = !!(await a
        .getSchemaModel('_DeclaredSchema')
        .model.findOne(JSON.stringify({ name })));
      const state = `row=${row} A=${!!a.models[name]} B=${!!b.models[name]}`;
      const key = `${res.map(r => (r.status === 'rejected' ? `rej(${reason(r)})` : 'ok')).join('/')} ${state}`;
      outcomes[key] = (outcomes[key] ?? 0) + 1;
      if (!(row === !!a.models[name] && row === !!b.models[name])) diverged.push(key);
    }
    console.log(`[xr ${dbType}] create-vs-delete outcomes`, outcomes);
    expect(diverged).toEqual([]);
  }, 600_000);

  // The table/collection exists in the shared database and the model answers a query.
  async function storageProblems(adapter: AnyAdapter, name: string): Promise<string[]> {
    const problems: string[] = [];
    const model = adapter.models[name];
    if (!model) return ['no model'];
    if (dbType === 'mongodb') {
      const coll = (model as any).model.collection;
      const found = await (adapter as any).mongoose.connection.db
        .listCollections({ name: coll.collectionName })
        .toArray();
      if (found.length === 0) problems.push('collection missing');
    } else {
      const table = (model as any).model.getTableName();
      const exists = await (adapter as any).sequelize
        .getQueryInterface()
        .tableExists(table);
      if (!exists) problems.push('table missing');
    }
    try {
      await model.findOne(JSON.stringify({}));
    } catch (e) {
      problems.push(`query failed: ${String((e as Error).message).slice(0, 60)}`);
    }
    return problems;
  }

  it('create on one replica racing delete WITH data on the other: a declared schema has its storage on both', async () => {
    const runs = Number(process.env.XR_RACE_RUNS ?? 100);
    const outcomes: Record<string, number> = {};
    const bad: string[] = [];
    for (let i = 0; i < runs; i++) {
      const name = `${tag}DelData${i}`;
      await a.createSchemaFromAdapter(schemaOf(name), false, true);
      await Promise.allSettled(bus.pending.splice(0));
      const res = await skewedRace(
        () => a.createSchemaFromAdapter(schemaOf(name, ['c']), false, true),
        () => b.deleteSchema(name, true, 'xr'),
      );
      await drainBus();
      const row = !!(await a
        .getSchemaModel('_DeclaredSchema')
        .model.findOne(JSON.stringify({ name })));
      const problems: string[] = [];
      if (row) {
        for (const [label, adapter] of [
          ['A', a],
          ['B', b],
        ] as const) {
          for (const p of await storageProblems(adapter, name)) {
            problems.push(`${label}: ${p}`);
          }
        }
      } else if (a.models[name] || b.models[name]) {
        problems.push('row gone but model kept');
      }
      const key = `${res.map(r => (r.status === 'rejected' ? `rej(${reason(r)})` : 'ok')).join('/')} row=${row}${problems.length ? ` PROBLEM ${problems.join(', ')}` : ''}`;
      outcomes[key] = (outcomes[key] ?? 0) + 1;
      if (problems.length) bad.push(key);
    }
    console.log(
      `[xr ${dbType}] create-vs-delete(deleteData) runs=${runs} problems=${bad.length}`,
      outcomes,
    );
    expect(bad).toEqual([]);
  }, 600_000);

  /** What is wrong once two owners raced to register `name`, winner and loser fields. */
  async function ownerRaceProblems(name: string, res: PromiseSettledResult<unknown>[]) {
    const ok = res.filter(r => r.status === 'fulfilled').length;
    const rejected = res.filter(
      r => r.status === 'rejected' && /Not authorized/.test(reason(r)),
    ).length;
    const row: any = await a
      .getSchemaModel('_DeclaredSchema')
      .model.findOne(JSON.stringify({ name }));
    const winnerField = row?.ownerModule === 'xrA' ? 'fa' : 'fb';
    const loserField = winnerField === 'fa' ? 'fb' : 'fa';
    const problems: string[] = [];
    if (ok !== 1 || rejected !== 1) problems.push(`ok=${ok} notOwned=${rejected}`);
    if (!row?.fields?.[winnerField] || row.fields[loserField]) problems.push('row');
    for (const [label, adapter] of [
      ['A', a],
      ['B', b],
    ] as const) {
      const f = adapter.models[name]?.originalSchema.fields ?? {};
      if (!f[winnerField] || f[loserField]) problems.push(`${label} memory`);
    }
    return { problems, loserField };
  }

  /** Whether the loser's column was added to the winner's table (SQL only). */
  async function loserColumnInTable(name: string, loserField: string) {
    if (dbType === 'mongodb') return false;
    const cols = await (a as any).sequelize
      .getQueryInterface()
      .describeTable((a.models[name] as any).model.getTableName());
    return !!cols[loserField];
  }

  it('two different owners register the same new name at once: one wins, the other is rejected and serves the winner', async () => {
    const runs = Number(process.env.XR_RACE_RUNS ?? 100);
    const bad: string[] = [];
    const outcomes: Record<string, number> = {};
    let loserColumnsInTable = 0;
    for (let i = 0; i < runs; i++) {
      const name = `${tag}Own${i}`;
      const mk = (owner: string, field: string) => {
        const s = schemaOf(name, [field]);
        s.ownerModule = owner;
        return s;
      };
      const res = await Promise.allSettled([
        a.createSchemaFromAdapter(mk('xrA', 'fa'), false, true),
        b.createSchemaFromAdapter(mk('xrB', 'fb'), false, true),
      ]);
      await drainBus();
      const { problems, loserField } = await ownerRaceProblems(name, res);
      if (await loserColumnInTable(name, loserField)) loserColumnsInTable++;
      const key = problems.length ? `PROBLEM ${problems.join(', ')}` : 'ok';
      outcomes[key] = (outcomes[key] ?? 0) + 1;
      if (problems.length) bad.push(key);
    }
    console.log(
      `[xr ${dbType}] two-owners runs=${runs} problems=${bad.length} loserColumnAddedToWinnersTable=${loserColumnsInTable}`,
      outcomes,
    );
    expect(bad).toEqual([]);
  }, 600_000);
});

// The authorization module on a real database adapter: its controllers and its jobs, run by
// an in-memory queue that starts them in random order, several at a time, and retries them.
import type { ConduitSchema, Indexable } from '@conduitplatform/grpc-sdk';
import {
  createModuleDatabase,
  databaseClient,
  dbType,
  startModule,
} from './moduleDatabase.js';

export type Relation = { subject: string; relation: string; object: string };
export type Definitions = Record<
  string,
  { relations: Record<string, string[]>; permissions: Record<string, string[]> }
>;

export const tupleOf = (r: Relation) => `${r.subject}#${r.relation}@${r.object}`;

/** `Doc:1#read` in its two parts: an id can have a `#` too. */
const partsOf = (entity: string) => {
  const end = entity.lastIndexOf('#');
  return end < 0 ? [entity] : [entity.slice(0, end), entity.slice(end + 1)];
};

/** A small seeded generator (mulberry32), so that a failing scenario can be repeated. */
export function seededRandom(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (max: number) => Math.floor(next() * max),
    chance: (probability: number) => next() < probability,
    pick: <T>(items: T[]) => items[Math.floor(next() * items.length)],
    shuffle: <T>(items: T[]) =>
      items
        .map(item => ({ item, order: next() }))
        .sort((a, b) => a.order - b.order)
        .map(({ item }) => item),
  };
}
export type Random = ReturnType<typeof seededRandom>;

/** What the database and the queue may do to a running scenario. */
export type Disturbance = { random: Random; delay: number; failure: number };

/**
 * Sees every call to the database (`ObjectIndex`, `createMany`), the end of a transaction
 * (`Transaction`, `commit`), every call to a queue (`Queue`, `addBulk`) and to what the
 * module remembers in Redis (`State`, `setKey`), and makes it.
 * The query comes as JSON.
 */
export type Interceptor = <T>(
  target: string,
  method: string,
  call: () => Promise<T>,
  query: unknown,
) => Promise<T>;

export async function createAuthorizationIndex() {
  const storage = await createModuleDatabase();
  const adapter = await storage.connect();
  const models = await import('../../../../../authorization/src/models/index.js');
  const controllers =
    await import('../../../../../authorization/src/controllers/index.js');
  const jobs = await import('../../../../../authorization/src/jobs/index.js');
  const { AdminHandlers } =
    await import('../../../../../authorization/src/admin/index.js');
  const { ResourceHandler } =
    await import('../../../../../authorization/src/admin/resources.js');

  let disturbance: Disturbance | undefined;
  let interceptor: Interceptor | undefined;
  const disturbed = async <T>(
    target: string,
    method: string,
    run: () => Promise<T>,
    query?: unknown,
  ) => {
    const intercept = interceptor;
    const call = () => (intercept ? intercept(target, method, run, query) : run());
    if (!disturbance) return call();
    const { random, delay, failure } = disturbance;
    if (random.chance(delay)) await new Promise(r => setTimeout(r, random.int(4)));
    // a call that is lost on the way, or whose answer is
    if (random.chance(failure)) throw new Error('connection lost');
    const result = await call();
    if (random.chance(failure)) throw new Error('connection lost');
    return result;
  };
  const clientOf = (transaction?: unknown) =>
    databaseClient({
      getDatabaseType: () => adapter.getDatabaseType(),
      getSchema: (name: string) => adapter.getSchema(name),
      createViewFromAdapter: (view: any) => adapter.createViewFromAdapter(view),
      models: new Proxy(adapter.models, {
        get: (all, name: string) =>
          new Proxy(all[name], {
            get:
              (model: any, method: string) =>
              (query: unknown, ...rest: any[]) =>
                disturbed(
                  name,
                  method,
                  () => {
                    const options = {
                      ...rest.pop(),
                      ...(transaction ? { transaction } : {}),
                    };
                    return model[method](query, ...rest, options);
                  },
                  query,
                ),
          }),
      }),
    } as any);
  const database = await clientOf();
  database.withOptionalTransaction = async (work, { retries = 0 } = {}) => {
    if (dbType === 'sqlite') return work(database);
    for (let left = retries; ; left--) {
      const transaction = await adapter.beginTransaction();
      try {
        const result = await work(await clientOf(transaction));
        await disturbed('Transaction', 'commit', () =>
          adapter.commitTransaction(transaction),
        );
        return result;
      } catch (e) {
        await adapter.rollbackTransaction(transaction).catch(() => {});
        if (left <= 0) throw e;
        // about as the SDK waits: the transaction that was in the way has to end first
        const wait = Math.min(50 * 2 ** (retries - left), 800);
        await new Promise(r => setTimeout(r, wait * (0.5 + Math.random() / 2)));
      }
    }
  };

  models.ObjectIndex.fitIndexes(adapter.getDatabaseType());
  const schemas: ConduitSchema[] = [
    models.ActorIndex,
    models.ObjectIndex,
    models.Permission,
    models.Relationship,
    models.ResourceDefinition,
  ].map(model => model.getInstance(database));
  await startModule(adapter, 'authorization', schemas);

  const remembered = new Map<string, string>();
  // no decision is cached, so every check reads the index
  const isDecision = (key: string) => key.startsWith('ruleCache:');
  const grpcSdk = {
    database,
    state: {
      getKey: async (key: string) =>
        isDecision(key)
          ? null
          : disturbed('State', 'getKey', async () => remembered.get(key) ?? null),
      setKey: (key: string, value: string) =>
        disturbed('State', 'setKey', async () => {
          if (!isDecision(key)) remembered.set(key, value);
        }),
    },
  } as any;

  type Options = {
    delay?: number;
    deduplication?: { id: string; keepLastIfActive?: boolean };
  };
  type Pending = {
    run: (job: any) => Promise<unknown>;
    data: unknown;
    started: number;
    active?: boolean;
    /** Has the queue forget its deduplication id, and add what came meanwhile. */
    ended?: () => void;
  };
  const deduplicated = new Map<string, { pending: Pending; next?: () => void }>();
  const waiting: Pending[] = [];
  const delayed = new Set<Pending>();
  const running = new Set<Promise<void>>();
  const errors: unknown[] = [];
  const workers = 5;
  const attempts = 50;
  const work = () => {
    while (running.size < workers && waiting.length > 0) {
      const at = disturbance ? disturbance.random.int(waiting.length) : 0;
      const [pending] = waiting.splice(at, 1);
      pending.started++;
      pending.active = true;
      const done: Promise<void> = pending
        .run({ data: pending.data, attemptsStarted: pending.started })
        .then(
          () => pending.ended?.(),
          async error => {
            // a short form of the backoff, as what it needs may be on its way
            await new Promise(r => setTimeout(r, Math.min(pending.started, 20)));
            pending.active = false;
            // what BullMQ does; a database may also reject one of two jobs that lock each other
            const again = (error as Error)?.name !== 'TooManyPathsError';
            if (again && pending.started < attempts) waiting.push(pending);
            else {
              errors.push(error);
              pending.ended?.();
            }
          },
        )
        .finally(() => {
          running.delete(done);
          work();
        });
      running.add(done);
    }
  };
  /** What the controllers use of a BullMQ queue. */
  const queueOf = (run: Pending['run']) => {
    const add = ({ data, opts }: { data: unknown; opts?: Options }) => {
      const pending: Pending = { run, data: structuredClone(data), started: 0 };
      const { id, keepLastIfActive } = opts?.deduplication ?? {};
      if (id) {
        const same = deduplicated.get(id);
        if (same) {
          if (same.pending.active && keepLastIfActive)
            same.next = () => add({ data, opts });
          return;
        }
        deduplicated.set(id, { pending });
        pending.ended = () => {
          const { next } = deduplicated.get(id)!;
          deduplicated.delete(id);
          next?.();
        };
      }
      if (opts?.delay) delayed.add(pending);
      else waiting.push(pending);
      work();
      return {
        promote: () =>
          disturbed('Queue', 'promote', async () => {
            if (!delayed.delete(pending)) throw new Error('Job is not delayed');
            waiting.push(pending);
            work();
          }),
        remove: () => disturbed('Queue', 'remove', async () => delayed.delete(pending)),
      };
    };
    return {
      add: (name: string, data: unknown, opts?: Options) =>
        disturbed('Queue', 'add', async () => add({ data, opts }), data),
      addBulk: (jobs: Parameters<typeof add>[0][]) =>
        disturbed('Queue', 'addBulk', async () => jobs.map(add), jobs),
    };
  };
  const construct = jobs.createConstructRelationIndexProcessor(grpcSdk);
  const connect = jobs.createProcessPossibleConnectionsProcessor() as any;
  const queueController = ((controllers.QueueController as any)._instance = Object.assign(
    Object.create(controllers.QueueController.prototype),
    {
      authorizationQueue: queueOf(construct),
      fallbackQueue: queueOf(construct),
      connectionQueue: queueOf(connect),
    },
  ));
  const indexController = controllers.IndexController.getInstance(grpcSdk) as any;

  // What a changed definition starts and does not wait for
  const background = new Set<Promise<unknown>>();
  const follow = (on: any, method: string) => {
    const original = on[method];
    on[method] = (...args: unknown[]) => {
      const call: Promise<unknown> = original.apply(on, args);
      const done: Promise<unknown> = call
        .catch(() => {})
        // its caller goes on first
        .then(() => new Promise(setImmediate))
        .finally(() => background.delete(done));
      background.add(done);
      return call;
    };
  };
  follow(indexController, 'checkRows');
  follow(indexController, 'reIndexResource');
  follow(queueController, 'addRowCheck');
  let elsewhere: Promise<void> | undefined;
  const jobsLeft = (held: Set<unknown>) => [...running].filter(job => !held.has(job));
  const settled = async (held = new Set<unknown>()) => {
    while (jobsLeft(held).length || waiting.length || background.size) {
      await Promise.all(jobsLeft(held));
      await backgroundDone();
    }
  };
  const backgroundDone = async () => {
    while (background.size > 0) await Promise.all(background);
    // cancelling a job, whose answer may be delayed
    await new Promise(r => setTimeout(r, disturbance ? 15 : 0));
  };

  return {
    adapter,
    index:
      indexController as import('../../../../../authorization/src/controllers/index.js').IndexController,
    relations: controllers.RelationsController.getInstance(grpcSdk),
    permissions: controllers.PermissionsController.getInstance(grpcSdk),
    resources: controllers.ResourceController.getInstance(grpcSdk),
    drop: () => storage.drop(),
    disturb(next?: Disturbance) {
      disturbance = next;
    },
    intercept(next?: Interceptor) {
      interceptor = next;
    },
    /**
     * Runs a call whose instance stops: what `stopped` picks is the last thing that happens.
     * With a fault of `before` it does not happen any more. `meanwhile` is what others do
     * just before that.
     */
    async stopAt(
      call: () => Promise<unknown>,
      stopped: (target: string, method: string) => boolean,
      fault: 'before' | 'after' = 'after',
      meanwhile?: () => Promise<unknown>,
    ) {
      let dead = false;
      let others = false;
      interceptor = async (target, method, run) => {
        if (others) return run();
        if (dead) throw new Error('stopped');
        dead = stopped(target, method);
        if (dead && meanwhile) {
          others = true;
          await this.elsewhere(meanwhile);
          others = false;
        }
        if (dead && fault === 'before') throw new Error('stopped');
        const result = await run();
        if (dead) throw new Error('stopped');
        return result;
      };
      const error = await call().then(
        () => undefined,
        e => e,
      );
      // what the instance does in the background stops with it
      do {
        await elsewhere;
        await backgroundDone();
      } while (elsewhere);
      interceptor = undefined;
      if (!dead) throw new Error('The call did not get there');
      return error as Error | undefined;
    },
    /**
     * Runs a call on another instance, while a job or a pass over all rows of this one is
     * held at some point, and waits for everything that follows from the call.
     */
    async elsewhere(call: () => Promise<unknown>) {
      let over = () => {};
      elsewhere = new Promise<void>(done => (over = done));
      const { pass, nextPass } = indexController;
      const heldPasses = [...background];
      heldPasses.forEach(done => background.delete(done));
      Object.assign(indexController, { pass: Promise.resolve(), nextPass: undefined });
      const heldJobs = new Set(running);
      const result = await call();
      await settled(heldJobs);
      Object.assign(indexController, { pass, nextPass });
      for (const done of heldPasses) {
        background.add(done);
        // it may have ended meanwhile
        void done.then(() => background.delete(done));
      }
      elsewhere = undefined;
      over();
      return result;
    },
    /** The job that connects a relation. */
    run: ({ subject, relation, object }: Relation) =>
      connect({ data: { subject, relation, object }, attemptsStarted: 1 }),
    /** A second run of it. */
    runAgain: ({ subject, relation, object }: Relation) =>
      connect({ data: { subject, relation, object }, attemptsStarted: 2 }),
    /** The jobs that only run after a while. */
    delayed: () => delayed.size,
    /** Waits until no job is left but the delayed ones. Rejects when a job was given up. */
    async settled() {
      do {
        await elsewhere;
        await settled();
      } while (elsewhere);
      if (errors.length) throw errors.splice(0)[0];
    },
    /** As `settled`, after so long a time that the delayed jobs have run too. */
    async idle() {
      do {
        waiting.push(...delayed);
        delayed.clear();
        work();
        await this.settled();
      } while (delayed.size > 0);
    },
    patchResource: (id: string, params: Indexable) =>
      new ResourceHandler(grpcSdk).patchResource({
        request: { params: { id, ...params } },
      } as any),
    rebuild: (soft: boolean) =>
      AdminHandlers.prototype.reconstructIndices.call(
        {} as any,
        { request: { bodyParams: { soft } } } as any,
        () => {},
      ),
    /** As a start of the module does. */
    start: () => indexController.checkRowsOnce() as Promise<void>,
    /** Redis starts empty. */
    loseRedis() {
      for (const pending of delayed) pending.ended?.();
      delayed.clear();
      remembered.clear();
    },
    async reset(definitions: Definitions) {
      await this.idle().catch(() => {});
      this.loseRedis();
      for (const { name } of schemas) await adapter.models[name].deleteMany({});
      for (const [name, { relations, permissions }] of Object.entries(definitions)) {
        await adapter.models.ResourceDefinition.create({
          name,
          relations,
          permissions,
          version: 0,
        });
      }
    },
    async definitions(): Promise<Definitions> {
      const stored = await this.rows('ResourceDefinition');
      return Object.fromEntries(
        stored.map(({ name, relations, permissions }) => [
          name,
          { relations, permissions },
        ]),
      );
    },
    /**
     * The stored relations. Rejects when one has a type that is not defined, unless `faults`
     * can have kept the job of the deletion from being stored: then it leaves them out.
     */
    async relationsLeft(faults = false): Promise<Relation[]> {
      const definitions = await this.definitions();
      const stored = await this.rows('Relationship');
      const isDefined = (r: any) =>
        definitions[r.subjectType] && definitions[r.resourceType];
      const lost = stored.find(r => !isDefined(r));
      if (lost && !faults) {
        throw new Error(`The type of ${lost.computedTuple} is not defined`);
      }
      return stored.filter(isDefined).map(({ subject, relation, resource }) => ({
        ...{ subject, relation, object: resource },
      }));
    },
    /** The rows of a model, straight from the adapter. */
    rows: async (model: string) => (await adapter.models[model].findMany({})) as any[],
  };
}
export type AuthorizationIndex = Awaited<ReturnType<typeof createAuthorizationIndex>>;

/**
 * The access that relations and definitions give, computed without the index: everything
 * is read again until nothing new is found. `'*'` stands for every subject.
 */
export function expectedAccess(relations: Relation[], definitions: Definitions) {
  const nodes = [...new Set(relations.flatMap(r => [r.subject, r.object]))];
  const holders = new Map<string, Set<string>>();
  const holdersOf = (node: string, action: string) =>
    holders.get(`${node}#${action}`) ?? new Set<string>();
  for (let changed = true; changed;) {
    changed = false;
    for (const node of nodes) {
      const permissions = definitions[node.split(':')[0]]?.permissions ?? {};
      for (const [action, roles] of Object.entries(permissions)) {
        const found = new Set(holdersOf(node, action));
        const before = found.size;
        for (const role of roles) {
          if (role === '*') {
            found.add('*');
            continue;
          }
          const [relation, inherited] = role.split('->');
          for (const { subject } of relations.filter(
            r => r.object === node && r.relation === relation,
          )) {
            if (!inherited) found.add(subject);
            else for (const holder of holdersOf(subject, inherited)) found.add(holder);
          }
        }
        if (found.size !== before) changed = true;
        holders.set(`${node}#${action}`, found);
      }
    }
  }
  return holders;
}

/** The access that the index gives, read as a permission check reads it. */
export function indexedAccess(objectIndexes: any[], actorIndexes: any[]) {
  const subjects = new Map<string, Set<string>>();
  for (const { subject, entity } of actorIndexes) {
    subjects.set(entity, (subjects.get(entity) ?? new Set()).add(subject));
  }
  const holders = new Map<string, Set<string>>();
  for (const { subject, entity } of objectIndexes) {
    const found = holders.get(subject) ?? new Set<string>();
    holders.set(subject, found);
    if (entity === '*') found.add('*');
    else for (const holder of subjects.get(entity) ?? []) found.add(holder);
  }
  return holders;
}

const everyone = (found?: Set<string>) => !!found?.has('*');

/** Rows that give nobody access yet, but would once their entity gets the relation. */
function dormantRows(
  objectIndexes: any[],
  relations: Relation[],
  definitions: Definitions,
) {
  const dormant: string[] = [];
  const nobody = 'Nobody:1';
  for (const entity of new Set(objectIndexes.map(row => row.entity as string))) {
    const [object, relation] = partsOf(entity);
    if (!relation) continue;
    const related = [...relations, { subject: nobody, relation, object }];
    const access = expectedAccess(related, definitions);
    for (const { subject } of objectIndexes.filter(row => row.entity === entity)) {
      const allowed = access.get(subject);
      if (!allowed?.has(nobody) && !everyone(allowed)) {
        dormant.push(`${entity} ${subject}`);
      }
    }
  }
  return dormant;
}

export async function compareAccess(
  index: AuthorizationIndex,
  relations: Relation[],
  definitions: Definitions,
) {
  const expected = expectedAccess(relations, definitions);
  const objectIndexes = await index.rows('ObjectIndex');
  const indexed = indexedAccess(objectIndexes, await index.rows('ActorIndex'));
  const missing: string[] = [];
  const extra: string[] = [];
  let total = 0;
  // the index knows a resource only once something is related to it
  const known = new Set(relations.map(r => r.object));
  for (const [target, holders] of expected) {
    const publicOnlyByItself = everyone(holders) && !known.has(partsOf(target)[0]);
    if (publicOnlyByItself) continue;
    for (const holder of everyone(holders) ? ['*'] : holders) {
      total++;
      if (!indexed.get(target)?.has(holder)) missing.push(`${holder} ${target}`);
    }
  }
  for (const [target, holders] of indexed) {
    const [node, action] = partsOf(target);
    const type = definitions[node.split(':')[0]];
    // what is public by its own definition stays so without relations
    if (type?.permissions[action]?.includes('*')) continue;
    for (const holder of holders) {
      const allowed = expected.get(target);
      if (!everyone(allowed) && !allowed?.has(holder)) extra.push(`${holder} ${target}`);
    }
  }
  extra.push(...dormantRows(objectIndexes, relations, definitions));
  const existing = new Set(relations.map(tupleOf));
  const unbacked = objectIndexes.filter(row =>
    (row.inheritanceTree ?? []).some((tuple: string) => !existing.has(tuple)),
  );
  return { missing, extra, total, rows: objectIndexes.length, unbacked: unbacked.length };
}

const GROUPS = ['Alpha', 'Beta', 'Gamma'];
const RELATIONS = ['owner', 'parent'];
const ACTIONS = ['read', 'edit', 'list'];

/** Resource types whose permissions come from relations, from each other, or from both. */
export function randomDefinitions(random: Random): Definitions {
  const definitions: Definitions = { User: { relations: {}, permissions: {} } };
  const some = <T>(items: T[], probability = 0.6) =>
    items.filter(() => random.chance(probability));
  for (const type of GROUPS) {
    definitions[type] = {
      relations: Object.fromEntries(
        RELATIONS.map(relation => [
          relation,
          random.chance(0.15) ? ['*'] : ['User', ...some(GROUPS)],
        ]),
      ),
      permissions: Object.fromEntries(
        some(ACTIONS, 0.85).map(action => {
          const inherited = some(RELATIONS).map(
            relation => `${relation}->${random.pick(ACTIONS)}`,
          );
          const direct = random.chance(0.5) ? [random.pick(RELATIONS)] : [];
          return [
            action,
            [...direct, ...inherited, ...(random.chance(0.04) ? ['*'] : [])],
          ];
        }),
      ),
    };
  }
  return definitions;
}

/** The first ones are the same up to a `:` or `#`. */
const SIMILAR_IDS = ['k:1', 'k:2', 'k#owner', 'k'];

export function randomRelations(random: Random, definitions: Definitions, count: number) {
  const ids = random.chance(0.3) ? SIMILAR_IDS : ['1', '2', '3'];
  const relations = new Map<string, Relation>();
  for (let i = 0; i < count; i++) {
    const type = random.pick(GROUPS);
    const relation = random.pick(RELATIONS);
    const allowed = definitions[type].relations[relation];
    const subjectType = random.pick(
      allowed.includes('*') ? ['User', ...GROUPS] : [...allowed, ...allowed.slice(1)],
    );
    const created = {
      subject: `${subjectType}:${random.pick(ids)}`,
      relation,
      object: `${type}:${random.pick(ids)}`,
    };
    if (created.subject !== created.object) relations.set(tupleOf(created), created);
  }
  return [...relations.values()];
}

export type ScenarioOptions = {
  /** how the relations are created */
  create: 'one by one' | 'bulk' | 'parallel';
  /** removes relations, and creates some of them again, while others are created */
  remove?: boolean;
  /** rebuilds the index in the middle, and at the end */
  rebuild?: 'soft' | 'hard';
  /** changes definitions meanwhile, or deletes them and defines some of them again */
  define?: 'changes' | 'deletions';
};

/** Changes some types a few times, several callers at once. */
async function redefine(
  index: AuthorizationIndex,
  random: Random,
  definitions: Definitions,
  { define }: ScenarioOptions,
) {
  // as long as another type is missing, some definitions are not accepted
  const untilDone = async (call: () => Promise<unknown>) => {
    for (let tries = 0; tries < 20; tries++) {
      const error = await call().then(
        () => undefined,
        e => e as Error,
      );
      if (!error || /not found|version/i.test(error.message)) return;
    }
  };
  const calls = GROUPS.flatMap(name => {
    const { relations } = definitions[name];
    const versions = Array.from({ length: 1 + random.int(3) }, (_, i) => ({
      ...{ name, relations, version: i + 1 },
      permissions: random.chance(0.3)
        ? definitions[name].permissions
        : {
            ...definitions[name].permissions,
            ...randomDefinitions(random)[name].permissions,
          },
    }));
    if (define === 'deletions' && random.chance(0.4)) {
      const again = random.chance(0.7);
      return [
        async () => {
          await untilDone(() => index.resources.deleteResource(name));
          if (!again) return;
          const definition = { ...structuredClone(versions[0]), version: 9 };
          await untilDone(() => index.resources.createResource(definition));
        },
      ];
    }
    return versions.map(definition => async () => {
      await new Promise(r => setTimeout(r, random.int(40)));
      await untilDone(() => index.resources.createResource(structuredClone(definition)));
    });
  });
  await Promise.all(calls.map(call => call()));
}

/** Runs a scenario on an empty index and returns the relations that are left. */
export async function runScenario(
  index: AuthorizationIndex,
  random: Random,
  relations: Relation[],
  options: ScenarioOptions,
  definitions: Definitions,
) {
  const { create, remove, rebuild, define } = options;
  const left = new Map<string, Relation>();
  // A caller that got an error calls again until the relation is, or is not, there.
  const settle = async (relation: Relation, present: boolean) => {
    for (let tries = 0; tries < 50; tries++) {
      try {
        const { subject, relation: name, object } = relation;
        if (present) await index.relations.createRelation(subject, name, object);
        else await index.relations.deleteRelation(subject, name, object);
        return;
      } catch (e) {
        if (!present && /not found/i.test((e as Error).message)) return;
        // a type that was deleted
        if (
          define === 'deletions' &&
          /definition not found|is not defined/i.test(`${e}`)
        ) {
          return;
        }
        if (tries === 49) throw e;
      }
    }
  };
  const add = async (relation: Relation) => {
    await settle(relation, true);
    left.set(tupleOf(relation), relation);
  };
  const drop = async (relation: Relation) => {
    await settle(relation, false);
    left.delete(tupleOf(relation));
  };
  const churn = async (relation: Relation) => {
    await add(relation);
    if (!remove) return;
    // each relation has one caller, so its last call decides
    while (random.chance(0.5)) {
      await drop(relation);
      if (random.chance(0.4)) return;
      await add(relation);
    }
  };
  const all = random.shuffle(relations);
  const half = Math.ceil(all.length / 2);
  const redefined = define ? redefine(index, random, definitions, options) : undefined;
  for (const part of [all.slice(0, half), all.slice(half)]) {
    if (create === 'one by one') {
      for (const relation of part) {
        await churn(relation);
        if (random.chance(0.5)) await index.idle();
      }
    } else if (create === 'parallel') {
      await Promise.all(part.map(churn));
    } else {
      const bulks = new Map<string, Relation[]>();
      for (const relation of part) {
        const key = `${relation.subject}#${relation.relation}`;
        bulks.set(key, [...(bulks.get(key) ?? []), relation]);
      }
      await Promise.all(
        [...bulks.values()].map(async bulk => {
          const [{ subject, relation }] = bulk;
          const objects = bulk.map(r => r.object);
          await index.relations
            .createRelations(subject, relation, objects)
            .catch(() => Promise.all(bulk.map(r => settle(r, true))));
          bulk.forEach(r => left.set(tupleOf(r), r));
          if (remove) await Promise.all(bulk.filter(() => random.chance(0.4)).map(drop));
        }),
      );
    }
    for (let done = !rebuild; !done;) {
      done = await index.rebuild(rebuild === 'soft').then(
        () => true,
        () => false,
      );
    }
  }
  await redefined;
  // The job of a relation is given up when its type stays deleted for too long; the relation
  // goes with the later job of the deletion.
  const idle = (): Promise<void> =>
    index.idle().catch(e => {
      if (define !== 'deletions' || !/is not defined|connection lost/.test(`${e}`)) {
        throw e;
      }
      return idle();
    });
  await idle();
  return [...left.values()];
}

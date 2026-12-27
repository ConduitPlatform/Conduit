import { mock } from 'node:test';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import {
  ActorIndex,
  ObjectIndex,
  Relationship,
  ResourceDefinition,
} from '../models/index.js';
import {
  IndexController,
  QueueController,
  RelationsController,
  ResourceController,
} from '../controllers/index.js';
import type { CheckIndexData, RelationOf } from '../controllers/index.controller.js';
import { processPossibleConnections } from '../jobs/possibleConnections.js';
import { withObjectIndexKey } from '../utils/index.js';

type Doc = { _id: string; [field: string]: any };
type Query = Record<string, any>;
type Job = { name: string; data: any; run: () => Promise<void>; last?: boolean };

const state = new Map<string, any>();
const MODELS = { ActorIndex, ObjectIndex, Relationship, ResourceDefinition };
export type ModelName = keyof typeof MODELS;

/**
 * The controllers and jobs on a database in memory, with a queue that a test runs itself.
 * Like SQL databases, it can store a relation twice.
 */
export class FakeAuthorization {
  readonly docs: Record<ModelName, Doc[]>;
  /** Runs before each call to the database; lets a test change something in between. */
  before: (call: string, query: any) => Promise<void> = async () => {};
  jobs: Job[] = [];
  /** Checks that wait for their time, in case the change that they are for stops. */
  delayed: CheckIndexData[] = [];
  waitingChecks = 0;
  ignoreCase = false;
  readonly index: IndexController;
  readonly relations: RelationsController;
  readonly resources: ResourceController;
  private nextId = 1;

  constructor() {
    const log = () => {};
    Object.defineProperty(ConduitGrpcSdk, 'Logger', {
      configurable: true,
      value: { log, info: log, warn: log, error: log },
    });
    this.docs = {
      ActorIndex: [],
      ObjectIndex: [],
      Relationship: [],
      ResourceDefinition: [],
    };
    for (const name of Object.keys(MODELS) as ModelName[]) {
      const model = this.model(name);
      mock.method(MODELS[name] as any, 'getInstance', () => model);
    }
    const queue = this.queue();
    mock.method(QueueController, 'getInstance', () => queue as any);
    state.clear(); // the controllers keep the first `grpcSdk`
    const grpcSdk: any = {
      state: {
        getKey: async (key: string) => state.get(key) ?? null,
        setKey: async (key: string, value: any) => void state.set(key, value),
      },
      bus: { publish: () => {} },
    };
    this.index = IndexController.getInstance(grpcSdk);
    this.relations = RelationsController.getInstance(grpcSdk);
    this.resources = ResourceController.getInstance(grpcSdk);
  }

  private model(name: ModelName) {
    const find = (query: Query) =>
      this.docs[name].filter(doc => matches(doc, query, this.ignoreCase));
    const call =
      <T extends any[], R>(method: string, run: (...args: T) => R) =>
      async (...args: T) => {
        await this.before(`${name}.${method}`, args[0]);
        return structuredClone(run(...structuredClone(args)));
      };
    const insert = (doc: object) => {
      const stored = {
        ...structuredClone(doc),
        _id: String(this.nextId++).padStart(6, '0'),
      };
      this.docs[name].push(stored);
      return stored;
    };
    const remove = (docs: Doc[]) => {
      this.docs[name] = this.docs[name].filter(doc => !docs.includes(doc));
    };
    return {
      findOne: call('findOne', (query: Query) => find(query)[0] ?? null),
      findMany: call(
        'findMany',
        (query: Query, _select?: string, skip = 0, limit?: number, _sort?: object) =>
          find(query).slice(skip, limit && skip + limit),
      ),
      countDocuments: call('countDocuments', (query: Query) => find(query).length),
      create: call('create', insert),
      createMany: call('createMany', (docs: any[]) =>
        docs
          .filter(({ key }) => !key || !this.docs[name].some(doc => doc.key === key))
          .map(insert),
      ),
      findByIdAndUpdate: call('findByIdAndUpdate', (_id: string, update: object) =>
        Object.assign(find({ _id })[0], update),
      ),
      deleteOne: call('deleteOne', (query: Query) => remove(find(query).slice(0, 1))),
      deleteMany: call('deleteMany', (query: Query) => remove(find(query))),
    };
  }

  private queue() {
    const add = (name: string, data: any, run: () => Promise<void>, last?: boolean) =>
      this.jobs.push({ name, data, run, last });
    const addCheckJob = async (
      data: CheckIndexData,
      options: { delay?: number } = {},
    ) => {
      if (options.delay) return void this.delayed.push(data);
      if (!data.removed) this.waitingChecks++;
      add('check', data, () => {
        if (!data.removed) this.waitingChecks--;
        return this.index.checkIndex(data);
      });
    };
    return {
      addRelationIndexJob: async (relations: RelationOf[], last?: boolean) => {
        for (const data of relations) {
          const { subject, relation, object } = data;
          const run = () =>
            this.index.constructRelationIndex(subject, relation, object, last);
          add('index', data, run, last);
        }
      },
      addPossibleConnectionJob: async (
        object: string,
        subject: string,
        relation: string,
        relatedPermissions: Record<string, string[]>,
        achievedPermissions: string[],
        last?: boolean,
      ) => {
        const data = {
          ...{ object, subject, relation, relatedPermissions, achievedPermissions },
        };
        add('connection', data, () => processPossibleConnections(data), last);
      },
      addCheckJob,
      prepareCheck: async (data: CheckIndexData) => {
        this.delayed.push(data);
        const cancel = async () => {
          this.delayed = this.delayed.filter(other => other !== data);
        };
        return { run: () => cancel().then(() => addCheckJob(data)), cancel };
      },
      addRemovalJobs: (removed: RelationOf[]) => addCheckJob({ removed }),
      addLaterCheck: async () => void this.delayed.push({ full: true, keep: true }),
      indexingSteps: async () => this.jobs.filter(job => job.name !== 'check').length,
      hasWaitingCheck: async () => this.waitingChecks > 0,
    };
  }

  async runJobs(delayed = true) {
    while (this.jobs.length) await this.nextJob().run();
    if (!delayed || !this.delayed.length) return;
    for (const data of this.delayed.splice(0)) await this.index.checkIndex(data);
    await this.runJobs();
  }

  /** As several workers do, whose calls to the database are answered in any order. */
  async runJobsTogether(random: () => number, workers = 5) {
    const calls: (() => void)[] = [];
    const errors: unknown[] = [];
    let running = 0;
    this.before = () => new Promise(resolve => calls.push(resolve));
    while (this.jobs.length || running) {
      while (this.jobs.length && running < workers) {
        running++;
        this.nextJob()
          .run()
          .catch(error => errors.push(error))
          .finally(() => running--);
      }
      await new Promise(setImmediate);
      if (errors.length) throw errors[0];
      calls.splice(Math.floor(random() * calls.length), 1)[0]?.();
    }
    this.before = async () => {};
  }

  /** Takes the job that a worker would take: those in the background come last. */
  nextJob() {
    const first = this.jobs.findIndex(job => !job.last);
    return this.jobs.splice(Math.max(first, 0), 1)[0];
  }

  /** Calls `run` once, before the first call to the database that `at` accepts. */
  once(at: (call: string, query: any) => boolean, run: () => Promise<unknown>) {
    this.before = async (call, query) => {
      if (!at(call, query)) return;
      this.before = async () => {};
      await run();
    };
  }

  async define(
    name: string,
    relations: Record<string, string[]>,
    permissions: Record<string, string[]>,
    version = 0,
  ) {
    await this.resources.createResource({ name, relations, permissions, version });
  }

  async relate(...tuples: [subject: string, relation: string, object: string][]) {
    for (const tuple of tuples) await this.relations.createRelation(...tuple);
    await this.runJobs();
  }

  /** Rows as another version, or a job that stopped, left them. */
  leave(name: ModelName, ...docs: object[]) {
    for (const doc of docs) {
      const _id = String(this.nextId++).padStart(6, '0');
      const row = name === 'ObjectIndex' ? withObjectIndexKey(doc) : doc;
      this.docs[name].push({ ...row, _id });
    }
  }

  can(subject: string, object: string, action = 'read') {
    return this.index.findIndex(subject, action, object);
  }
}

function matches(doc: Doc, query: Query, ignoreCase: boolean): boolean {
  const fold = (value: unknown) =>
    ignoreCase && typeof value === 'string' ? value.toLowerCase() : value;
  return Object.entries(query).every(([field, condition]) => {
    if (condition === undefined) return true; // left out over gRPC
    if (field === '$or') return condition.some((q: Query) => matches(doc, q, ignoreCase));
    if (field === '$and')
      return condition.every((q: Query) => matches(doc, q, ignoreCase));
    const value = doc[field];
    const is = (other: unknown) =>
      Array.isArray(value)
        ? value.map(fold).includes(fold(other))
        : fold(value) === fold(other);
    if (Array.isArray(condition)) return String(value) === String(condition);
    if (condition === null || typeof condition !== 'object') return is(condition);
    return Object.entries<any>(condition).every(([operator, operand]) => {
      if (operator === '$in') return operand.some(is);
      if (operator === '$ne') return !is(operand);
      if (operator === '$gt') return value > operand;
      if (operator === '$exists') return (value !== undefined) === operand;
      throw new Error(`${operator} is not supported`);
    });
  });
}

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';

type Options = Record<string, any>;
const queues: Record<string, Options> = {};
const workers: Record<string, Options> = {};
const jobs: {
  queue: string;
  data: unknown;
  opts: Options;
  promote: jest.Mock;
  remove: jest.Mock;
}[] = [];

jest.unstable_mockModule('bullmq', () => ({
  UnrecoverableError: class extends Error {},
  Queue: class {
    constructor(
      private readonly name: string,
      options: Options,
    ) {
      queues[name] = options;
    }
    addBulk = async (added: { data: unknown; opts: Options }[]) =>
      added.map(({ data, opts }) => {
        const job = {
          queue: this.name,
          data,
          opts,
          promote: jest.fn(async () => {}),
          remove: jest.fn(async () => {}),
        };
        jobs.push(job);
        return job;
      });
    add = async (_: string, data: unknown, opts: Options) =>
      (await this.addBulk([{ data, opts }]))[0];
  },
  Worker: class {
    constructor(name: string, _: unknown, options: Options) {
      workers[name] = options;
    }
    on() {}
  },
}));
const { QueueController } = await import('../queue.controller.js');
const { ResourceDefinition } = await import('../../models/index.js');

describe('the index queues', () => {
  const names = [
    'authorization-index-queue',
    'authorization-fallback-queue',
    'authorization-connection-queue',
  ];
  const warn = jest.fn();
  let queue: InstanceType<typeof QueueController>;

  beforeEach(() => {
    jobs.length = 0;
    warn.mockReset();
    Object.defineProperty(ConduitGrpcSdk, 'Logger', {
      configurable: true,
      value: { warn },
    });
    queue = new QueueController({
      redisManager: { getUnprefixedClient: () => ({}), bullMQOptions: () => ({}) },
    } as unknown as ConduitGrpcSdk);
    queue.addRelationIndexWorker();
    queue.addConnectionWorker();
  });

  it('try a job again, and survive an instance that is stopped often', () => {
    for (const name of names) {
      expect(queues[name].defaultJobOptions).toMatchObject({
        backoff: { type: 'exponential', delay: 1000 },
      });
      // while the database is away, as BullMQ counts it
      const { attempts, backoff } = queues[name].defaultJobOptions;
      const minutes = (backoff.delay * (2 ** (attempts - 1) - 1)) / 60_000;
      expect(minutes).toBeGreaterThan(30);
      expect(workers[name].maxStalledCount).toBe(10);
    }
  });

  it('do not keep finished jobs, or a trace of every attempt', () => {
    for (const name of names) {
      expect(queues[name].defaultJobOptions.stackTraceLimit).toBe(1);
      expect(workers[name]).toMatchObject({
        removeOnComplete: { age: 3600, count: 1000 },
        removeOnFail: { age: 24 * 3600 },
      });
    }
  });

  describe('fallback jobs', () => {
    const relation = { subject: 'User:1', relation: 'member', object: 'Team:1' };
    const definition = { versions: { Team: 'id 1 date' }, resource: 'Team' };

    // 0.17.0-alpha.14 works on the index queue, and gives the access of a relation back
    // that is no longer stored.
    it('are in a queue that no earlier version works on', async () => {
      await queue.addFallbackJobs([{ relation }, definition]);
      await queue.addRelationIndexJob([relation]);
      expect(jobs.map(job => job.queue)).toEqual([
        'authorization-fallback-queue',
        'authorization-fallback-queue',
        'authorization-index-queue',
      ]);
    });

    describe('that check every row', () => {
      beforeEach(() => {
        const updatedAt = new Date(0).toISOString();
        jest.spyOn(ResourceDefinition, 'getInstance').mockReturnValue({
          findMany: async () => [{ _id: 'id', name: 'Team', version: 1, updatedAt }],
        } as any);
      });
      afterEach(() => jest.restoreAllMocks());
      const versions = { Team: `id 1 ${new Date(0).toISOString()}` };

      it('are added once while one waits, and again while one runs', async () => {
        await queue.addRowCheck('now');
        expect(jobs).toMatchObject([{ queue: 'authorization-fallback-queue' }]);
        expect(jobs[0].data).toEqual({ versions, relations: true });
        expect(jobs[0].opts).toEqual({
          // thousands of others can wait after a crash
          lifo: true,
          deduplication: { id: 'rows-now', keepLastIfActive: true },
        });
      });

      // Replacing one that has failed and waits to be tried again would lose its versions.
      it('are never replaced, and come late enough for the last call', async () => {
        jest.useFakeTimers({ now: 60_000 });
        await queue.addRowCheck('later');
        jest.setSystemTime(119_999);
        await queue.addRowCheck('later');
        jest.setSystemTime(120_000);
        await queue.addRowCheck('later');
        jest.useRealTimers();
        const ids = jobs.map(({ opts }) => opts.deduplication.id);
        expect(ids[1]).toBe(ids[0]);
        expect(ids[2]).not.toBe(ids[0]);
        for (const { opts } of jobs) {
          expect(Object.keys(opts.deduplication)).toEqual(['id']);
          // the first one also serves a call that comes a minute after it
          expect(opts.delay - 60_000).toBeGreaterThan(4 * 60 * 1000);
        }
      });
    });

    it('wait for longer than any call takes', async () => {
      await queue.addFallbackJobs([{ relation }, definition]);
      expect(jobs.map(({ data }) => data)).toEqual([{ relation }, definition]);
      // a removal can be tried four times, a minute each
      for (const { opts } of jobs) expect(opts.delay).toBeGreaterThan(4 * 60 * 1000);
    });

    it.each([
      ['run', 'promote', 'remove'],
      ['cancel', 'remove', 'promote'],
    ] as const)('%s, and never fail the call', async (action, called, other) => {
      const fallback = await queue.addFallbackJobs([{ relation }, definition]);
      jobs[0][called].mockImplementation(async () => {
        throw new Error('already started');
      });
      await fallback[action]();
      for (const job of jobs) {
        expect(job[called]).toHaveBeenCalledTimes(1);
        expect(job[other]).not.toHaveBeenCalled();
      }
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['run', 'promote'],
      ['cancel', 'remove'],
    ] as const)(
      'do not hold the call to %s when Redis is away',
      async (action, called) => {
        jest.useFakeTimers();
        const fallback = await queue.addFallbackJobs([{ relation }]);
        let back = () => {};
        jobs[0][called].mockImplementation(
          () => new Promise<void>(done => (back = done)),
        );
        const done = jest.fn();
        void fallback[action]().then(done);
        await jest.advanceTimersByTimeAsync(3000);
        const answered = done.mock.calls.length;
        back();
        await jest.advanceTimersByTimeAsync(0);
        jest.useRealTimers();
        expect(answered).toBe(1);
        expect(warn).toHaveBeenCalledTimes(1);
      },
    );
  });
});

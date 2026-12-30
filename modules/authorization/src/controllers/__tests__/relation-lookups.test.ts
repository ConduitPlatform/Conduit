import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ActorIndex, Relationship, ResourceDefinition } from '../../models/index.js';
import { IndexController } from '../index.controller.js';
import { QueueController } from '../queue.controller.js';
import { RelationsController } from '../relations.controller.js';

type Read = (query: Record<string, unknown>, options?: object) => Promise<unknown>;

// A replica may not have a relation yet, or still have it: a deletion would find nothing to
// do, and a creation would find its relation there.
describe('looking for the relation to create or delete', () => {
  const row = {
    ...{ _id: '1', subject: 'User:1', relation: 'member', resource: 'Team:1' },
    computedTuple: 'User:1#member@Team:1',
  };
  const relationship = {
    findOne: jest.fn<Read>(),
    findMany: jest.fn<Read>(),
    create: jest.fn(async () => row),
    createMany: jest.fn(async () => [row]),
    deleteMany: jest.fn(async () => ({ deletedCount: 1 })),
  };
  const actorIndex = { findMany: jest.fn<Read>() };
  const index = {
    constructRelationIndex: jest.fn(async () => {}),
    removeRelations: jest.fn(async () => ['Team:1#member']),
    hasManyRows: jest.fn(async () => false),
    settleRemoval: jest.fn(async () => {}),
  };
  const jobs = { run: jest.fn(async () => {}), cancel: jest.fn(async () => {}) };
  const addFallbackJobs = jest.fn<(rows: unknown[]) => Promise<typeof jobs>>(
    async () => jobs,
  );
  const setKey = jest.fn(async (): Promise<void> => {});
  const addRelationIndexJob = jest.fn<(jobs: unknown[]) => Promise<void>>(async () => {});
  let relations: RelationsController;

  const store = (stored: boolean) => {
    relationship.findOne.mockResolvedValue(stored ? row : null);
    relationship.findMany.mockResolvedValue(stored ? [row] : []);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    actorIndex.findMany.mockResolvedValue([{ entity: 'Team:1#member' }]);
    (RelationsController as unknown as { _instance?: unknown })._instance = undefined;
    const use = (target: object, value: object) =>
      jest
        .spyOn(target as typeof Relationship, 'getInstance')
        .mockReturnValue(value as any);
    use(Relationship, relationship);
    use(ActorIndex, actorIndex);
    use(ResourceDefinition, {
      findOne: async () => ({ relations: { member: ['User'] } }),
      findMany: async () => [{ name: 'Team', relations: { member: ['User'] } }],
    });
    use(IndexController, index);
    use(QueueController, { addFallbackJobs, addRelationIndexJob });
    relations = RelationsController.getInstance({
      database: { withOptionalTransaction: (work: (db?: unknown) => unknown) => work() },
      state: { setKey },
    } as unknown as ConduitGrpcSdk);
  });
  afterEach(() => {
    const reads = [
      ...relationship.findOne.mock.calls,
      ...relationship.findMany.mock.calls,
      ...actorIndex.findMany.mock.calls,
    ];
    expect(reads.length).toBeGreaterThan(0);
    for (const [, options] of reads) {
      expect(options).toMatchObject({ readPreference: 'primary' });
    }
    jest.restoreAllMocks();
  });

  it('reads the primary to create one', async () => {
    store(false);
    await relations.createRelation('User:1', 'member', 'Team:1');
    expect(index.constructRelationIndex).toHaveBeenCalledTimes(1);
    expect(jobs.cancel).toHaveBeenCalledTimes(1);
  });

  it('reads the primary to find that it exists and is indexed', async () => {
    store(true);
    await relations.createRelation('User:1', 'member', 'Team:1');
    expect(relationship.create).not.toHaveBeenCalled();
    expect(index.constructRelationIndex).not.toHaveBeenCalled();
  });

  it('reads the primary to create several', async () => {
    store(false);
    await relations.createRelations('User:1', 'member', ['Team:1']);
    expect(jobs.run).toHaveBeenCalledTimes(1);
  });

  it('refuses to create none', async () => {
    store(false);
    await expect(relations.createRelations('User:1', 'member', [])).rejects.toThrow();
    expect(relationship.createMany).not.toHaveBeenCalled();
  });

  it('reads the primary to find that some exist', async () => {
    store(true);
    const create = () => relations.createRelations('User:1', 'member', ['Team:1']);
    await expect(create()).rejects.toThrow(/exist/);
    expect(addRelationIndexJob).not.toHaveBeenCalled();
    actorIndex.findMany.mockResolvedValue([]);
    await expect(create()).rejects.toThrow(/exist/);
    expect(addRelationIndexJob.mock.calls).toEqual([
      [[{ subject: 'User:1', relation: 'member', object: 'Team:1' }]],
    ]);
  });

  it.each([
    ['by its sides', () => relations.deleteRelation('User:1', 'member', 'Team:1')],
    ['by its id', () => relations.deleteRelationById('1')],
    ['with others', () => relations.deleteAllRelations({ resource: 'Team:1' })],
  ])('reads the primary to delete it %s', async (_, remove) => {
    store(true);
    await remove();
    expect(relationship.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('cleans up for a relation that is gone, with a job behind it', async () => {
    store(false);
    // it may be created again just now, and lose its rows
    index.settleRemoval.mockImplementationOnce(async () => {
      expect(addFallbackJobs.mock.calls).toEqual([
        [[{ relation: { subject: 'User:1', relation: 'member', object: 'Team:1' } }]],
      ]);
      expect(jobs.cancel).not.toHaveBeenCalled();
    });
    await expect(relations.deleteRelation('User:1', 'member', 'Team:1')).rejects.toThrow(
      /not found/i,
    );
    expect(index.settleRemoval).toHaveBeenCalledWith([
      { subject: 'User:1', relation: 'member', object: 'Team:1' },
    ]);
    expect(jobs.cancel).toHaveBeenCalledTimes(1);
  });

  // ioredis keeps a call until Redis is back, and makes it then.
  describe('while Redis is away', () => {
    let back: (() => void)[];
    const away = <T>(answer: T) => new Promise<T>(done => back.push(() => done(answer)));
    /** The time a call takes, and its error. */
    const timed = async (call: Promise<unknown>) => {
      const from = Date.now();
      let error: unknown;
      let done = false;
      void call.catch(e => (error = e)).finally(() => (done = true));
      while (!done && Date.now() - from < 10_000) {
        await jest.advanceTimersByTimeAsync(10);
      }
      return { error: error as Error | undefined, took: Date.now() - from };
    };

    beforeEach(() => {
      back = [];
      jest.useFakeTimers();
      addFallbackJobs.mockImplementation(() => away(jobs));
      setKey.mockImplementation(() => away(undefined));
    });
    afterEach(async () => {
      addFallbackJobs.mockImplementation(async () => jobs);
      setKey.mockImplementation(async () => {});
      back.forEach(answer => answer());
      await jest.advanceTimersByTimeAsync(0);
      jest.useRealTimers();
    });

    it.each([
      ['one', () => relations.createRelation('User:1', 'member', 'Team:1')],
      ['several', () => relations.createRelations('User:1', 'member', ['Team:1'])],
    ])('creates none, also not afterwards: %s', async (_, create) => {
      store(false);
      const { error, took } = await timed(create());
      expect(error?.message).toMatch(/Redis/);
      expect(took).toBeLessThan(3000);
      back.forEach(answer => answer());
      await jest.advanceTimersByTimeAsync(0);
      expect(relationship.create).not.toHaveBeenCalled();
      expect(relationship.createMany).not.toHaveBeenCalled();
    });

    it('removes relations, and waits for the first of them only', async () => {
      store(true);
      const rows = Array.from({ length: 250 }, (_, i) => ({ ...row, _id: `${i}` }));
      relationship.findMany.mockResolvedValue(rows);
      const { error, took } = await timed(
        relations.deleteAllRelations({ resource: 'Team:1' }),
      );
      expect(error).toBeUndefined();
      expect(took).toBeLessThan(3000);
      expect(relationship.deleteMany).toHaveBeenCalledTimes(3);
      expect(index.settleRemoval).toHaveBeenCalledTimes(3);
    });

    it('reports a cleanup that failed, as no job is there to repeat it', async () => {
      store(true);
      index.settleRemoval.mockRejectedValueOnce(new Error('connection lost'));
      const { error } = await timed(relations.deleteRelationById('1'));
      expect(error?.message).toBe('connection lost');
    });

    it('cleans up for a relation that is gone', async () => {
      store(false);
      const { error, took } = await timed(
        relations.deleteRelation('User:1', 'member', 'Team:1'),
      );
      expect(error?.message).toMatch(/not found/i);
      expect(took).toBeLessThan(3000);
      expect(index.settleRemoval).toHaveBeenCalledTimes(1);
    });
  });
});

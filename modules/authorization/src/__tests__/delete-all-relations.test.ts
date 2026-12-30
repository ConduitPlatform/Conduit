import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ModuleError } from '@conduitplatform/module-tools';
import { status } from '@grpc/grpc-js';
import Authorization from '../Authorization.js';
import { IndexController } from '../controllers/index.controller.js';
import { QueueController } from '../controllers/queue.controller.js';
import { RelationsController } from '../controllers/relations.controller.js';
import { Relationship } from '../models/index.js';

type Row = { _id: string; subject: string; relation: string; resource: string };

describe('deleteAllRelations', () => {
  const findMany =
    jest.fn<(query: Record<string, unknown>, options?: object) => Promise<Row[]>>();
  const deleteMany = jest.fn<(query: { _id: { $in: string[] } }) => Promise<unknown>>();
  const removeRelations = jest.fn<(...args: unknown[]) => Promise<string[]>>();
  const hasManyRows = jest.fn<(relations: unknown[]) => Promise<boolean>>();
  const settleRemoval = jest.fn<(...args: unknown[]) => Promise<void>>();
  const jobs = { run: jest.fn(async () => {}), cancel: jest.fn(async () => {}) };
  const addFallbackJobs = jest.fn<(work: unknown[]) => Promise<typeof jobs>>();
  const manyRows = () =>
    Array.from({ length: 250 }, (_, i) => ({
      ...{ _id: `${i}`, subject: `User:${i}`, relation: 'member', resource: 'Team:1' },
    }));
  let loaded: boolean;
  let rpc: (request: Record<string, string>) => Promise<unknown>;

  beforeEach(() => {
    loaded = true;
    findMany.mockReset().mockResolvedValue([
      { _id: '1', subject: 'User:1', relation: 'member', resource: 'Team:1' },
      { _id: '2', subject: 'User:2', relation: 'owner', resource: 'Team:1' },
    ]);
    deleteMany.mockReset().mockResolvedValue({ deletedCount: 2 });
    removeRelations.mockReset().mockResolvedValue(['Team:1#member']);
    hasManyRows.mockReset().mockResolvedValue(false);
    settleRemoval.mockReset().mockResolvedValue(undefined);
    addFallbackJobs.mockReset().mockResolvedValue(jobs);
    jobs.run.mockClear();
    jobs.cancel.mockClear();
    (RelationsController as unknown as { _instance?: unknown })._instance = undefined;
    jest.spyOn(Relationship, 'getInstance').mockReturnValue({
      findMany,
      deleteMany,
    } as unknown as Relationship);
    jest.spyOn(IndexController, 'getInstance').mockReturnValue({
      removeRelations,
      hasManyRows,
      settleRemoval,
    } as unknown as IndexController);
    jest
      .spyOn(QueueController, 'getInstance')
      .mockReturnValue({ addFallbackJobs } as unknown as QueueController);
    const relationsController = RelationsController.getInstance({
      database: { withOptionalTransaction: (work: (db?: unknown) => unknown) => work() },
      state: { setKey: async () => {} },
    } as unknown as ConduitGrpcSdk);
    rpc = async request => {
      const callback = jest.fn();
      await Authorization.prototype.deleteAllRelations.call(
        {
          database: {},
          grpcSdk: {},
          ...(loaded ? { relationsController } : {}),
        } as unknown as Authorization,
        { request } as Parameters<Authorization['deleteAllRelations']>[0],
        callback as Parameters<Authorization['deleteAllRelations']>[1],
      );
      expect(callback).toHaveBeenCalledTimes(1);
      return callback.mock.calls[0];
    };
  });

  it.each([
    [{ subject: '', resource: 'Team:1' }, { resource: 'Team:1' }],
    [{ subject: 'User:1', resource: '' }, { subject: 'User:1' }],
    [
      { subject: 'User:1', resource: 'Team:1' },
      { subject: 'User:1', resource: 'Team:1' },
    ],
  ])('looks for the sides that are present in %j', async (request, query) => {
    expect(await rpc(request)).toEqual([null, {}]);
    expect(findMany.mock.calls).toStrictEqual([[query, { readPreference: 'primary' }]]);
    expect(deleteMany.mock.calls.map(([{ _id }]) => _id)).toEqual([{ $in: ['1', '2'] }]);
    expect(removeRelations).toHaveBeenCalledTimes(1);
    expect(settleRemoval.mock.calls).toEqual([
      [
        [
          { subject: 'User:1', relation: 'member', object: 'Team:1' },
          { subject: 'User:2', relation: 'owner', object: 'Team:1' },
        ],
        ['Team:1#member'],
      ],
    ]);
    // what a job wrote without checking it is cleaned up later
    expect(jobs.cancel).not.toHaveBeenCalled();
    expect(jobs.run).not.toHaveBeenCalled();
  });

  it('leaves the cleanup after a removed relation to the queue when it fails', async () => {
    settleRemoval.mockRejectedValueOnce(new Error('connection lost'));
    expect(await rpc({ subject: '', resource: 'Team:1' })).toEqual([null, {}]);
    expect(jobs.run).toHaveBeenCalledTimes(1);
  });

  it('has the jobs for the cleanup before it removes relations', async () => {
    addFallbackJobs.mockImplementation(async () => {
      expect(deleteMany).not.toHaveBeenCalled();
      return jobs;
    });
    expect(await rpc({ subject: '', resource: 'Team:1' })).toEqual([null, {}]);
    expect(addFallbackJobs.mock.calls).toEqual([
      [
        [
          { relation: { subject: 'User:1', relation: 'member', object: 'Team:1' } },
          { relation: { subject: 'User:2', relation: 'owner', object: 'Team:1' } },
        ],
      ],
    ]);
  });

  it('removes many relations with a few calls', async () => {
    const rows = manyRows();
    findMany.mockResolvedValue(rows);
    await rpc({ subject: '', resource: 'Team:1' });
    expect(deleteMany.mock.calls.flatMap(([{ _id }]) => _id.$in)).toEqual(
      rows.map(({ _id }) => _id),
    );
    for (const step of [addFallbackJobs, removeRelations, deleteMany, settleRemoval]) {
      expect(step).toHaveBeenCalledTimes(3);
    }
  });

  it('removes fewer relations at once when many rows are inherited through them', async () => {
    const rows = manyRows();
    findMany.mockResolvedValue(rows);
    // through the first of them
    hasManyRows.mockImplementation(async relations =>
      relations.some(relation => (relation as { subject: string }).subject === 'User:0'),
    );
    await rpc({ subject: '', resource: 'Team:1' });
    const chunks = deleteMany.mock.calls.map(([{ _id }]) => _id.$in);
    expect(chunks.flat()).toEqual(rows.map(({ _id }) => _id));
    expect(chunks.map(({ length }) => length)).toEqual([
      ...Array(10).fill(1),
      ...Array(9).fill(10),
      ...[100, 50],
    ]);
  });

  it('refuses a request without a subject and a resource', async () => {
    await expect(rpc({ subject: '', resource: '' })).rejects.toThrow(
      'Subject or resource must be provided',
    );
    expect(findMany).not.toHaveBeenCalled();
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it('succeeds when there are no relations', async () => {
    findMany.mockResolvedValue([]);
    expect(await rpc({ subject: '', resource: 'Team:1' })).toEqual([null, {}]);
  });

  it('reports a failure and leaves the relations that are not done for a retry', async () => {
    findMany.mockResolvedValue(manyRows());
    removeRelations
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('connection lost'));
    await expect(rpc({ subject: '', resource: 'Team:1' })).rejects.toThrow(
      'connection lost',
    );
    expect(deleteMany).toHaveBeenCalledTimes(1);
    // of the second ones it is not known if they are gone, so their jobs are left to find out
    expect(addFallbackJobs).toHaveBeenCalledTimes(2);
    expect(jobs.cancel).not.toHaveBeenCalled();
  });

  describe('when the module was started while it is switched off', () => {
    beforeEach(() => {
      loaded = false;
    });

    it('removes the relations that were stored before', async () => {
      expect(await rpc({ subject: '', resource: 'Team:1' })).toEqual([null, {}]);
      expect(deleteMany).toHaveBeenCalledTimes(1);
    });

    it('succeeds when it was never switched on', async () => {
      findMany.mockRejectedValue(
        new ModuleError({
          grpcCode: status.NOT_FOUND,
          conduitCode: 'SCHEMA_NOT_FOUND',
          message: 'Schema Relationship not defined yet',
          description: '',
        }),
      );
      expect(await rpc({ subject: 'User:1', resource: '' })).toEqual([null, {}]);
    });

    it('reports a failure', async () => {
      findMany.mockRejectedValue(new Error('connection lost'));
      await expect(rpc({ subject: 'User:1', resource: '' })).rejects.toThrow(
        'connection lost',
      );
    });
  });
});

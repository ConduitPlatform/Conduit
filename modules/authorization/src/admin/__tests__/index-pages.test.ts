import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ObjectIndex, Relationship, ResourceDefinition } from '../../models/index.js';
import { IndexController, QueueController } from '../../controllers/index.js';
import { AdminHandlers } from '../index.js';

type Row = { _id: string; [field: string]: unknown };

/** Like SQL databases, reads rows in another order each time unless they are sorted. */
function findMany(rows: Row[]) {
  let reads = 0;
  return async (
    query: Record<string, any>,
    { sort, skip = 0, limit }: Record<string, any> = {},
  ) => {
    const after = query._id?.$gt ?? '';
    const start = sort ? 0 : (++reads * 700) % rows.length;
    return [...rows.slice(start), ...rows.slice(0, start)]
      .filter(row => row._id > after)
      .slice(skip, limit && skip + limit);
  };
}

const makeRows = <T extends object>(count: number, fields: (i: number) => T) =>
  Array.from({ length: count }, (_, i) => ({
    _id: String(i).padStart(6, '0'),
    ...fields(i),
  }));

describe('reading every row in pages', () => {
  beforeEach(() => {
    const log = () => {};
    Object.defineProperty(ConduitGrpcSdk, 'Logger', {
      configurable: true,
      value: { info: log, warn: log },
    });
  });
  afterEach(() => jest.restoreAllMocks());

  it('reconstructs the indexes of every relation once', async () => {
    const relations = makeRows(3500, i => ({
      subject: `User:${i}`,
      relation: 'owner',
      resource: `Doc:${i}`,
    }));
    jest
      .spyOn(ResourceDefinition, 'getInstance')
      .mockReturnValue({ findMany: async () => [{ name: 'User' }] } as any);
    jest.spyOn(Relationship, 'getInstance').mockReturnValue({
      countDocuments: async () => relations.length,
      findMany: findMany(relations),
    } as any);
    const queued: string[] = [];
    let checks = 0;
    jest.spyOn(QueueController, 'getInstance').mockReturnValue({
      addRelationIndexJob: async (jobs: { subject: string }[]) => {
        queued.push(...jobs.map(job => job.subject));
      },
      addRowCheck: async () => checks++,
    } as any);

    const call = { request: { bodyParams: { soft: true } } } as any;
    await AdminHandlers.prototype.reconstructIndices.call({} as any, call, () => {});

    expect(queued.sort()).toEqual(relations.map(relation => relation.subject).sort());
    expect(checks).toBe(1);
  });

  it('removes every index inherited through a deleted resource type', async () => {
    const trees = [
      ['Team:1#owner@File:1'],
      ['User:1#owner@Folder:1', 'Folder:1#owner@Team:1'],
      ['Team1:1#owner@File:1', 'MyTeam:1#owner@File:1'],
      ['User:Team#owner@File:Team'],
      [],
    ];
    const indexes = makeRows(3500, i => ({
      subject: 'File:1#read',
      // of a version that left the start of the path out: no definition tells if it is given
      entity: 'Group:1#member',
      inheritanceTree: trees[i % trees.length],
    }));
    const removed: string[] = [];
    const deleteMany = async (query: Record<string, any>) => {
      removed.push(...(query._id?.$in ?? []));
    };
    jest
      .spyOn(ResourceDefinition, 'getInstance')
      .mockReturnValue({ findMany: async () => [] } as any);
    // the relations of the type are deleted before
    jest
      .spyOn(Relationship, 'getInstance')
      .mockReturnValue({ findMany: async () => [] } as any);
    jest
      .spyOn(ObjectIndex, 'getInstance')
      .mockReturnValue({ deleteMany, findMany: findMany(indexes) } as any);

    const setKey = async () => {};
    await IndexController.getInstance({ state: { setKey } } as any).checkRows({
      type: 'Team',
    });

    expect(removed).toEqual(
      indexes.filter((_, i) => i % trees.length < 2).map(index => index._id),
    );
  });
});

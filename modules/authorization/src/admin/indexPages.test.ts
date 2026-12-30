import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ObjectIndex, Relationship, ResourceDefinition } from '../models/index.js';
import { IndexController, QueueController } from '../controllers/index.js';
import { AdminHandlers } from './index.js';

type Row = { _id: string; [field: string]: unknown };

/** Like SQL databases, reads rows in another order each time unless they are sorted. */
function findMany(rows: Row[]) {
  let reads = 0;
  return async (
    query: Record<string, any>,
    _select?: string,
    skip = 0,
    limit?: number,
    sort?: Record<string, number>,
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
  afterEach(() => mock.restoreAll());

  it('reconstructs the indexes of every relation once', async () => {
    const relations = makeRows(3500, i => ({
      subject: `User:${i}`,
      relation: 'owner',
      resource: `Doc:${i}`,
    }));
    const findRelations = findMany(relations);
    mock.method(
      ResourceDefinition,
      'getInstance',
      () => ({ findMany: async () => [{ name: 'User' }] }) as any,
    );
    mock.method(
      Relationship,
      'getInstance',
      () =>
        ({
          countDocuments: async () => relations.length,
          findMany: findRelations,
        }) as any,
    );
    const queued: string[] = [];
    const checks: object[] = [];
    mock.method(
      QueueController,
      'getInstance',
      () =>
        ({
          addRelationIndexJob: async (jobs: { subject: string }[]) => {
            queued.push(...jobs.map(job => job.subject));
          },
          addCheckJob: async (data: object) => void checks.push(data),
        }) as any,
    );

    const call = { request: { bodyParams: { soft: true } } } as any;
    await AdminHandlers.prototype.reconstructIndices.call({} as any, call, () => {});

    assert.deepEqual(queued.sort(), relations.map(relation => relation.subject).sort());
    assert.deepEqual(checks, [{ full: true }]);
  });

  it('removes every index that no definition gives', async () => {
    const trees = [
      ['Team:1#owner@File:1'],
      ['User:1#owner@Folder:1', 'Folder:1#owner@Team:1', 'Team:1#owner@File:1'],
      ['MyTeam:1#owner@File:1'],
      ['User:Team#owner@File:1'],
      [],
    ];
    const indexes = makeRows(3500, i => {
      const inheritanceTree = trees[i % trees.length];
      const holder = inheritanceTree[0]?.split('#')[0] ?? 'File:1';
      return { subject: 'File:1#read', entity: `${holder}#owner`, inheritanceTree };
    });
    const permissions = { read: ['owner', 'owner->read'] };
    const definitions = ['User', 'Folder', 'MyTeam', 'File'].map(name => ({
      ...{ name, permissions },
    }));
    mock.method(
      ResourceDefinition,
      'getInstance',
      () => ({ findMany: async () => definitions }) as any,
    );
    mock.method(Relationship, 'getInstance', () => ({ findMany: async () => [] }) as any);
    const findIndexes = findMany(indexes);
    const removed: string[] = [];
    const deleteMany = async (query: Record<string, any>) => {
      removed.push(...query._id.$in);
    };
    mock.method(
      ObjectIndex,
      'getInstance',
      () => ({ deleteMany, findMany: findIndexes }) as any,
    );

    const state = { getKey: async () => 'true', setKey: async () => {} };
    await IndexController.getInstance({ state } as any).checkRows();

    assert.deepEqual(
      removed,
      indexes.filter((_, i) => i % trees.length < 2).map(index => index._id),
    );
  });
});

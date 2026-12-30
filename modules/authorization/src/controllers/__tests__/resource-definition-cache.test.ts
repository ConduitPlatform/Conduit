import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import {
  ActorIndex,
  ObjectIndex,
  Relationship,
  ResourceDefinition,
} from '../../models/index.js';
import { IndexController } from '../index.controller.js';
import { QueueController } from '../queue.controller.js';
import { RelationsController } from '../relations.controller.js';
import { ResourceController } from '../resource.controller.js';

function resetSingleton(target: { _instance?: unknown }) {
  target._instance = undefined;
}

describe('resource definition cache invalidation', () => {
  const events: string[] = [];
  const grpcSdk = {
    state: {
      setKey: jest.fn(async (key: string) => {
        if (key === 'ruleCache:globalVer') events.push('invalidate');
      }),
    },
    bus: { publish: jest.fn() },
  } as unknown as ConduitGrpcSdk;
  const definitionFindOne =
    jest.fn<(query: Record<string, unknown>) => Promise<unknown>>();
  const definitionCreate =
    jest.fn<(document: Record<string, unknown>) => Promise<unknown>>();
  const definitionUpdate =
    jest.fn<(query: Record<string, unknown>, document: object) => Promise<unknown>>();
  const definitionDelete =
    jest.fn<(query: Record<string, unknown>) => Promise<unknown>>();
  let resources: ResourceController;
  let expected: object;
  /** What nobody waits for. */
  const background = () => new Promise(setImmediate);

  beforeEach(() => {
    events.length = 0;
    expected = {};
    definitionFindOne.mockReset();
    definitionCreate.mockReset();
    definitionUpdate.mockReset();
    definitionDelete.mockReset();
    definitionCreate.mockImplementation(async () => {
      events.push('create');
      return { _id: 'def-1', name: 'Team', version: 0 };
    });
    definitionUpdate.mockImplementation(async () => {
      events.push('update');
      return { _id: 'def-1', name: 'Team', version: 2 };
    });
    definitionDelete.mockImplementation(async () => {
      events.push('delete');
      return { deletedCount: 1 };
    });

    resetSingleton(ResourceController as unknown as { _instance?: unknown });
    resetSingleton(IndexController as unknown as { _instance?: unknown });
    resetSingleton(RelationsController as unknown as { _instance?: unknown });
    jest.spyOn(ResourceDefinition, 'getInstance').mockReturnValue({
      findOne: definitionFindOne,
      create: definitionCreate,
      updateOne: definitionUpdate,
      deleteOne: definitionDelete,
      countDocuments: jest.fn(async () => 0),
      findMany: jest.fn(async () => []),
    } as unknown as ResourceDefinition);
    jest.spyOn(ActorIndex, 'getInstance').mockReturnValue({
      deleteMany: jest.fn(async () => undefined),
      findMany: jest.fn(async () => []),
    } as unknown as ActorIndex);
    jest.spyOn(ObjectIndex, 'getInstance').mockReturnValue({
      deleteMany: jest.fn(async () => undefined),
      findMany: jest.fn(async () => {
        events.push('check rows');
        return [];
      }),
    } as unknown as ObjectIndex);
    jest.spyOn(Relationship, 'getInstance').mockReturnValue({
      deleteMany: jest.fn(async () => undefined),
      findMany: jest.fn(async () => {
        events.push('read relations');
        return [];
      }),
    } as unknown as Relationship);
    jest.spyOn(QueueController, 'getInstance').mockReturnValue({
      addFallbackJobs: async (work: unknown[]) => {
        expect(work).toEqual([{ versions: {}, resource: 'Team', ...expected }]);
        events.push('prepare');
        return {
          run: async () => events.push('index'),
          cancel: async () => events.push('cancel'),
        };
      },
      addRowCheck: async (when: string) => events.push(`check ${when}`),
    } as unknown as QueueController);
    resources = ResourceController.getInstance(grpcSdk);
  });

  it('invalidates after a resource definition is created', async () => {
    definitionFindOne.mockResolvedValue(null);

    await resources.createResource({
      name: 'Team',
      version: 0,
      permissions: { read: ['member'] },
      relations: {},
    });

    await background();
    // there are no rows of an earlier definition
    expect(events.sort()).toEqual([
      'cancel',
      'create',
      'invalidate',
      'prepare',
      'read relations',
    ]);
  });

  it('invalidates after a resource definition is updated', async () => {
    definitionFindOne.mockResolvedValue({
      _id: 'def-1',
      name: 'Team',
      version: 1,
      permissions: { read: ['member'] },
      relations: {},
    });

    await resources.updateResourceDefinition(
      { name: 'Team' },
      {
        name: 'Team',
        version: 2,
        permissions: { read: ['member'] },
        relations: {},
      },
    );

    await background();
    expect(events.slice(0, 2)).toEqual(['prepare', 'update']);
    // for the call, and after the check
    expect(events.filter(event => event === 'invalidate')).toHaveLength(2);
    expect(events.slice(-2)).toEqual(['check later', 'cancel']);
    expect(events).toEqual(expect.arrayContaining(['check rows', 'read relations']));
  });

  // Storing it can still succeed after that, so the job stays.
  it('does not index a definition that is not there after a failure', async () => {
    definitionFindOne.mockResolvedValue(null);
    definitionCreate.mockRejectedValue(new Error('connection lost'));

    await expect(
      resources.createResource({
        name: 'Team',
        version: 0,
        permissions: { read: ['member'] },
        relations: {},
      }),
    ).rejects.toThrow('connection lost');

    expect(events).toEqual(['prepare']);
  });

  it('invalidates after a resource definition is deleted', async () => {
    definitionFindOne.mockResolvedValue({ _id: 'def-1', name: 'Team' });

    expected = { deleted: true };

    await resources.deleteResource('Team');

    // the job stays, for relations that are just being created
    expect(events).toEqual(['prepare', 'delete', 'check rows', 'invalidate']);
  });

  it('does not invalidate while rebuilding or removing resource indexes', async () => {
    await IndexController.getInstance().reIndexResource('Team');
    await RelationsController.getInstance().removeResource('Team');

    expect(events).not.toContain('invalidate');
  });
});

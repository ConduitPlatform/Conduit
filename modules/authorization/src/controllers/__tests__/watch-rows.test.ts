import { afterEach, expect, it, jest } from '@jest/globals';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ResourceDefinition } from '../../models/index.js';
import { IndexController } from '../index.controller.js';
import { QueueController } from '../queue.controller.js';

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('notices definitions that an earlier version changes, and a loss of Redis', async () => {
  jest.useFakeTimers();
  const error = jest.fn();
  Object.defineProperty(ConduitGrpcSdk, 'Logger', {
    configurable: true,
    value: { error },
  });
  let version = 1;
  const read = jest.fn(async () => [{ _id: 'id', name: 'Team', version, updatedAt: '' }]);
  jest
    .spyOn(ResourceDefinition, 'getInstance')
    .mockReturnValue({ findMany: read } as unknown as ResourceDefinition);
  let checked: string | null = JSON.stringify({ Team: 'id 1 ' });
  const addRowCheck = jest.fn(async () => {});
  jest
    .spyOn(QueueController, 'getInstance')
    .mockReturnValue({ addRowCheck } as unknown as QueueController);
  const index = IndexController.getInstance({
    state: { getKey: async () => checked },
  } as unknown as ConduitGrpcSdk);
  const checksAfter = async (act: () => void) => {
    addRowCheck.mockClear();
    act();
    await jest.advanceTimersByTimeAsync(10 * 60 * 1000);
    return addRowCheck.mock.calls;
  };

  await index.watchRows();
  // a new configuration calls it again
  await index.watchRows();
  read.mockClear();
  expect(await checksAfter(() => {})).toEqual([]);
  // one small read is all that it costs
  expect(read).toHaveBeenCalledTimes(1);
  expect(await checksAfter(() => (version = 2))).toEqual([['now']]);
  expect(await checksAfter(() => (checked = JSON.stringify({ Team: 'id 2 ' })))).toEqual(
    [],
  );
  expect(await checksAfter(() => (checked = null))).toEqual([['now']]);

  read.mockRejectedValueOnce(new Error('connection lost'));
  expect(await checksAfter(() => {})).toEqual([]);
  expect(error).toHaveBeenCalledTimes(1);
  expect(await checksAfter(() => {})).toEqual([['now']]);
});

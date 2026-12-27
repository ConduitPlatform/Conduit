import { afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { Indexable, ParsedRouterRequest } from '@conduitplatform/grpc-sdk';
import { ChatMessage, ChatRoom } from '../models/index.js';
import { ChatRoutes } from './index.js';

/** Lists the messages of a user who takes part in `rooms`; `queries` are the reads made. */
async function getMessages(rooms: Indexable[]) {
  const queries: Indexable[] = [];
  const stored = [{ _id: 'm1', room: 'r1' }];
  mock.method(ChatRoom, 'getInstance', () => ({ findMany: async () => rooms }));
  mock.method(ChatMessage, 'getInstance', () => ({
    findMany: async (query: Indexable) => {
      queries.push(query);
      return stored;
    },
    countDocuments: async (query: Indexable) => {
      queries.push(query);
      return stored.length;
    },
  }));
  const routes = Object.create(ChatRoutes.prototype) as ChatRoutes;
  const response = await routes.getMessages({
    request: { params: {}, context: { user: { _id: 'u1' } } },
  } as unknown as ParsedRouterRequest);
  return { response, queries };
}

describe('getMessages without a room', () => {
  afterEach(() => mock.restoreAll());

  it('returns nothing to a user without rooms', async () => {
    const { response, queries } = await getMessages([]);
    assert.deepEqual(response, { messages: [], count: 0 });
    assert.deepEqual(queries, []);
  });

  it("reads the messages of the user's rooms", async () => {
    const { response, queries } = await getMessages([{ _id: 'r1' }]);
    assert.deepEqual(response, { messages: [{ _id: 'm1', room: 'r1' }], count: 1 });
    const query = { room: { $in: ['r1'] }, deleted: false };
    assert.deepEqual(queries, [query, query]);
  });
});

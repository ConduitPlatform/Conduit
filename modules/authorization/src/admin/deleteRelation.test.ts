import { afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { RelationsController } from '../controllers/index.js';
import { Relationship } from '../models/index.js';
import { RelationHandler } from './relations.js';

describe('deleting a relation', () => {
  afterEach(() => mock.restoreAll());

  const remove = (findOne: () => Promise<unknown>) => {
    const deleteRelationById = mock.fn(async () => {});
    mock.method(Relationship, 'getInstance', () => ({ findOne }) as any);
    mock.method(
      RelationsController,
      'getInstance',
      () => ({ deleteRelationById }) as any,
    );
    const call = { request: { params: { id: 'r1' } } } as any;
    const answer = RelationHandler.prototype.deleteRelation(call);
    return { answer, deleteRelationById };
  };

  it('reports a failed lookup and deletes nothing', async () => {
    const { answer, deleteRelationById } = remove(async () => {
      throw new Error('Cast to ObjectId failed');
    });
    await assert.rejects(answer, /Cast to ObjectId failed/);
    assert.equal(deleteRelationById.mock.callCount(), 0);
  });

  it('reports a relation that does not exist', async () => {
    const { answer, deleteRelationById } = remove(async () => null);
    await assert.rejects(answer, /Relation not found/);
    assert.equal(deleteRelationById.mock.callCount(), 0);
  });
});

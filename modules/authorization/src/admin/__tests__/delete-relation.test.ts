import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { RelationsController } from '../../controllers/index.js';
import { Relationship } from '../../models/index.js';
import { RelationHandler } from '../relations.js';

describe('deleting a relation', () => {
  afterEach(() => jest.restoreAllMocks());

  const remove = (findOne: () => Promise<unknown>) => {
    const deleteRelationById = jest.fn(async () => undefined);
    jest.spyOn(Relationship, 'getInstance').mockReturnValue({ findOne } as any);
    jest
      .spyOn(RelationsController, 'getInstance')
      .mockReturnValue({ deleteRelationById } as any);
    const request = { params: { id: 'r1' } };
    const answer = RelationHandler.prototype.deleteRelation({ request } as any);
    return { answer, deleteRelationById };
  };

  it('reports a failed lookup and deletes nothing', async () => {
    const { answer, deleteRelationById } = remove(async () => {
      throw new Error('Cast to ObjectId failed');
    });
    await expect(answer).rejects.toThrow('Cast to ObjectId failed');
    expect(deleteRelationById).not.toHaveBeenCalled();
  });

  it('reports a relation that does not exist', async () => {
    const { answer, deleteRelationById } = remove(async () => null);
    await expect(answer).rejects.toMatchObject({ conduitCode: 'RELATION_NOT_FOUND' });
    expect(deleteRelationById).not.toHaveBeenCalled();
  });
});

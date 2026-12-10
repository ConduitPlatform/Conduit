import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { projectUser, projectUsers } from './userProjection.js';

const populatedUser = {
  _id: 'u1',
  username: 'alice',
  email: 'alice@example.com',
  hashedPassword: 'x',
};

describe('projectUser', () => {
  it('keeps only _id and public fields of a populated user', () => {
    assert.deepEqual(projectUser(populatedUser, ['username']), {
      _id: 'u1',
      username: 'alice',
    });
  });

  it('honours a configured field list', () => {
    assert.deepEqual(projectUser(populatedUser, ['username', 'email']), {
      _id: 'u1',
      username: 'alice',
      email: 'alice@example.com',
    });
  });

  it('passes non-populated references through', () => {
    assert.equal(projectUser('u1'), 'u1');
    assert.equal(projectUser(null), null);
    assert.equal(projectUser(undefined), undefined);
    const objectIdLike = { _bsontype: 'ObjectId', id: 'abc' };
    assert.equal(projectUser(objectIdLike), objectIdLike);
  });
});

describe('projectUsers', () => {
  it('projects arrays of populated users and leaves ids untouched', () => {
    const room = {
      _id: 'r1',
      participants: [populatedUser, 'u2'],
      creator: populatedUser,
    };
    const result = projectUsers(room, ['participants', 'creator'], ['username']);
    assert.deepEqual(result, {
      _id: 'r1',
      participants: [{ _id: 'u1', username: 'alice' }, 'u2'],
      creator: { _id: 'u1', username: 'alice' },
    });
    assert.equal(room.participants[0], populatedUser);
  });

  it('projects nested paths inside lists of documents', () => {
    const messages = [
      {
        _id: 'm1',
        senderUser: populatedUser,
        readBy: [populatedUser],
        room: { _id: 'r1', participants: [populatedUser] },
      },
      { _id: 'm2', senderUser: 'u1', readBy: ['u1'], room: 'r1' },
    ];
    const result = projectUsers(
      messages,
      ['senderUser', 'readBy', 'room.participants'],
      ['username'],
    );
    const projected = { _id: 'u1', username: 'alice' };
    assert.deepEqual(result[0], {
      _id: 'm1',
      senderUser: projected,
      readBy: [projected],
      room: { _id: 'r1', participants: [projected] },
    });
    assert.deepEqual(result[1], messages[1]);
  });

  it('defaults to the username field', () => {
    assert.deepEqual(projectUsers({ sender: populatedUser }, ['sender']), {
      sender: { _id: 'u1', username: 'alice' },
    });
  });
});

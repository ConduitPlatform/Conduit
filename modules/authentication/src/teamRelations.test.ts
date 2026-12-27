import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { TeamsAdmin } from './admin/team.js';
import Authentication from './Authentication.js';
import { TeamsHandler } from './handlers/team.js';
import { Team } from './models/index.js';

const log = () => {};
Object.defineProperty(ConduitGrpcSdk, 'Logger', {
  value: { log, info: log, warn: log, error: log },
});

describe('relations of a team when the authorization module fails once', () => {
  let team: any;
  let failure: string | undefined;
  let relations: string[];

  beforeEach(() => {
    failure = '13 INTERNAL: database unavailable';
    team = { _id: 't', name: 'team', parentTeam: 'old' };
    relations = ['Team:old Team:t', 'Team:t Doc:1', 'User:u Team:t'];
    (Team as any)._instance = {
      findOne: async ({ _id }: any) => (_id === 't' ? team : { _id }),
      findByIdAndUpdate: async (_: string, fields: object) => Object.assign(team, fields),
      deleteOne: async () => (team = null),
      updateMany: async () => {},
    };
  });

  const remove = (gone: (relation: string) => boolean, message?: string) => {
    if (failure) {
      const error = new Error(failure);
      failure = undefined;
      throw error;
    }
    if (message && !relations.some(gone)) throw new Error(message);
    relations = relations.filter(relation => !gone(relation));
  };
  const context: any = {
    grpcSdk: {
      authorization: {
        can: async () => ({ allow: true }),
        deleteAllRelations: async ({ subject, resource }: any) =>
          remove(r => r.startsWith(`${subject} `) || r.endsWith(` ${resource}`)),
        deleteRelation: async ({ subject, resource }: any) =>
          remove(
            r => r === `${subject} ${resource}`,
            '13 INTERNAL: Relation does not exist',
          ),
        createRelation: async ({ subject, resource }: any) =>
          void relations.push(`${subject} ${resource}`),
      },
    },
  };
  const call: any = {
    request: {
      params: { teamId: 't' },
      context: { user: { _id: 'u' }, jwtPayload: { sudo: true } },
    },
  };

  for (const [by, handler] of [
    ['an admin', TeamsAdmin],
    ['an owner', TeamsHandler],
  ] as const) {
    it(`lets ${by} delete the team again`, async () => {
      const deleteTeam = () => handler.prototype.deleteTeam.call(context, call);
      await assert.rejects(deleteTeam());
      await deleteTeam();
      assert.deepEqual([team, relations], [null, []]);
    });
  }

  it('gives the team no new parent while the old one has access', async () => {
    const update = () =>
      new Promise<any>(resolve =>
        Authentication.prototype.updateTeam.call(
          context,
          { request: { teamId: 't', newParentTeamId: 'new' } } as any,
          resolve,
        ),
      );
    assert.ok(await update());
    assert.equal(team.parentTeam, 'old');
    assert.equal(await update(), null);
    assert.equal(team.parentTeam, 'new');
    assert.ok(!relations.includes('Team:old Team:t'));
    assert.ok(relations.includes('Team:new Team:t'));
    // the relation of the parent is gone already
    relations = [];
    assert.equal(await update(), null);
  });
});

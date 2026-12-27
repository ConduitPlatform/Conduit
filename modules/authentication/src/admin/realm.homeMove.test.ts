import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ConduitGrpcSdk, ParsedRouterRequest } from '@conduitplatform/grpc-sdk';
import { ConfigController, ModuleError } from '@conduitplatform/module-tools';
import * as models from '../models/index.js';
import Authentication from '../Authentication.js';
import { errors } from '../errors.js';
import { createFakeDatabase } from '../utils/fakeDatabase.testutil.js';
import { createFakeRegistry } from '../utils/fakeSession.testutil.js';
import { configureSessionServices } from '../utils/sessionServices.js';
import { RealmsAdmin } from './realm.js';

const { table, tables, database } = createFakeDatabase();
[
  models.AccessToken,
  models.OAuthConsent,
  models.OAuthGrant,
  models.RealmMembership,
  models.RealmSettings,
  models.RefreshToken,
  models.Team,
  models.User,
].forEach(model => model.getInstance(database));

type Rel = { subject: string; resource: string; relation: string };
let relations: Rel[] = [];
let failing: string | undefined;
const matching = (query: Partial<Rel>) =>
  relations.filter(r =>
    Object.entries(query).every(([k, v]) => k === 'limit' || r[k as keyof Rel] === v),
  );
const calls = {
  findRelation: async (query: Partial<Rel>) => ({ relations: matching(query) }),
  createRelation: async (relation: Rel) => {
    if (!matching(relation).length) relations.push(relation);
  },
  deleteRelation: async (relation: Rel) => {
    const [found] = matching(relation);
    if (!found) throw new ModuleError({ ...errors.TEAM_NOT_FOUND, ...missing });
    relations = relations.filter(r => r !== found);
  },
  deleteAllRelations: async (query: Partial<Rel>) => {
    const found = matching(query);
    relations = relations.filter(r => !found.includes(r));
  },
};
const missing = { conduitCode: 'RELATION_NOT_FOUND', message: 'Relation not found' };
const authorization = Object.fromEntries(
  Object.entries(calls).map(([name, run]) => [
    name,
    async (query: any) => {
      if (failing === name) throw new Error('authorization failed');
      return run(query);
    },
  ]),
);
const grpcSdk = { database, authorization } as unknown as ConduitGrpcSdk;

const on = (team: string, subject = 'User:u1') =>
  relations.filter(r => r.subject === subject && r.resource === `Team:${team}`).length;
const membership = (realm: string) =>
  table('RealmMembership').find(m => m.realm === realm)?.membershipType;
const realmTeam = (_id: string) => ({
  _id,
  name: _id,
  realm: { enabled: true, slug: _id },
});

beforeEach(() => {
  for (const key of Object.keys(tables)) tables[key] = [];
  relations = [];
  failing = undefined;
  configureSessionServices({ registry: createFakeRegistry() as any });
  ConfigController.getInstance().config = {
    teams: { enabled: true, realms: { enabled: true } },
  };
  table('Team').push(realmTeam('r1'), realmTeam('r2'));
  table('Team').push({ _id: 'sub', name: 'sub', parentTeam: 'r1' });
});

describe('moving a user to another home realm', () => {
  const move = (realmTeamId: string | null) =>
    new RealmsAdmin(grpcSdk).moveUserHomeRealm({
      request: { params: { id: 'u1', realmTeamId } },
    } as unknown as ParsedRouterRequest);

  beforeEach(() => {
    table('User').push({ _id: 'u1', email: 'a@b.c', homeRealm: 'r1' });
    table('RealmMembership').push({ user: 'u1', realm: 'r1', membershipType: 'home' });
    for (const team of ['r1', 'sub']) {
      relations.push({
        subject: 'User:u1',
        relation: 'member',
        resource: `Team:${team}`,
      });
    }
  });

  for (const target of ['r2', null]) {
    it(`to ${target ?? 'none'} can be repeated when the relations are not removed`, async () => {
      failing = 'deleteAllRelations';
      await assert.rejects(move(target), /authorization failed/);
      assert.equal(table('User')[0].homeRealm, target);
      failing = undefined;
      await move(target);
      assert.deepEqual([on('r1'), on('sub')], [0, 0]);
      assert.equal(membership('r1'), undefined);
      assert.equal(membership('r2'), target ? 'home' : undefined);
      assert.equal(on('r2'), target ? 1 : 0);
    });
  }

  it('can be repeated when the new relation is not created', async () => {
    failing = 'createRelation';
    await assert.rejects(move('r2'), /authorization failed/);
    assert.equal(table('User')[0].homeRealm, 'r1');
    failing = undefined;
    await move('r2');
    assert.equal(on('r2'), 1);
    assert.equal(on('r1'), 0);
  });

  it('keeps the realms where the user is a guest', async () => {
    table('Team').push(realmTeam('r3'));
    table('RealmMembership').push({ user: 'u1', realm: 'r3', membershipType: 'guest' });
    relations.push({ subject: 'User:u1', relation: 'member', resource: 'Team:r3' });
    await move('r2');
    await move('r2');
    assert.equal(membership('r3'), 'guest');
    assert.equal(on('r3'), 1);
  });
});

describe('moving a team to another parent', () => {
  const move = () =>
    new Promise<Error | null>(resolve => {
      const module = Object.assign(Object.create(Authentication.prototype), {
        _grpcSdk: grpcSdk,
      }) as Authentication;
      const request = { teamId: 'sub', newParentTeamId: 'p2' };
      module.updateTeam({ request } as any, error => resolve(error as Error | null));
    });

  it('can be repeated when the relation of the old parent is not removed', async () => {
    ConfigController.getInstance().config = { teams: { enabled: true } };
    table('Team').push({ _id: 'p2', name: 'p2' });
    relations.push({ subject: 'Team:r1', relation: 'owner', resource: 'Team:sub' });
    failing = 'deleteRelation';
    assert.ok(await move());
    assert.equal(table('Team').find(t => t._id === 'sub')!.parentTeam, 'r1');
    failing = undefined;
    assert.equal(await move(), null);
    assert.equal(on('sub', 'Team:r1'), 0);
    // one that is gone already does not stop a new attempt
    table('Team').find(t => t._id === 'sub')!.parentTeam = 'r1';
    assert.equal(await move(), null);
    assert.equal(on('sub', 'Team:p2'), 1);
    assert.equal(table('Team').find(t => t._id === 'sub')!.parentTeam, 'p2');
  });
});

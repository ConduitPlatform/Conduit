import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import { TeamsHandler } from './team.js';
import { Team, Token, User } from '../models/index.js';
import { createFakeDatabase } from '../utils/fakeDatabase.testutil.js';
import { deleteUserTeamRelations } from '../utils/realm.js';

const { table, tables, database } = createFakeDatabase();
Team.getInstance(database);
Token.getInstance(database);
User.getInstance(database);

type Rel = { subject: string; resource: string; relation: string };

// Authorization client stub: `can` answers from `allowed`, relations live in `relations`.
function setAuthorization(grpcSdk: { authorization?: unknown }, allowed: string[]) {
  const relations: Rel[] = [];
  const state = {
    allowed: new Set(allowed),
    relations,
    calls: [] as string[],
    failCreate: false,
  };
  grpcSdk.authorization = {
    can: async ({ actions }: { actions: string[] }) => ({
      allow: actions.every(action => state.allowed.has(action)),
    }),
    findRelation: async (q: {
      subject?: string;
      resource?: string;
      relation?: string;
    }) => {
      const found = relations.filter(
        r =>
          (!q.subject || r.subject === q.subject) &&
          (!q.resource || r.resource === q.resource) &&
          (!q.relation || r.relation === q.relation),
      );
      return {
        relations: found.map(r => ({ ...r })),
        count: found.length,
      };
    },
    deleteAllRelations: async ({
      subject,
      resource,
    }: {
      subject: string;
      resource: string;
    }) => {
      for (let i = relations.length - 1; i >= 0; i--) {
        if (relations[i].subject === subject && relations[i].resource === resource) {
          relations.splice(i, 1);
        }
      }
    },
    deleteRelation: async ({ subject, resource, relation }: Rel) => {
      state.calls.push('delete:' + relation);
      for (let i = relations.length - 1; i >= 0; i--) {
        const r = relations[i];
        if (r.subject === subject && r.resource === resource && r.relation === relation) {
          relations.splice(i, 1);
        }
      }
    },
    createRelation: async ({
      subject,
      resource,
      relation,
    }: {
      subject: string;
      resource: string;
      relation: string;
    }) => {
      state.calls.push('create:' + relation);
      if (state.failCreate) throw new Error('create failed');
      relations.push({ subject, resource, relation });
    },
  };
  return state;
}

const TEAM = 'team1';

// the fake database matches dotted query paths against flat keys
function invitation(token: string) {
  return { _id: 'tok-' + token, token, data: { teamId: TEAM }, 'data.teamId': TEAM };
}
const resource = 'Team:' + TEAM;

const grpcSdk = { database } as unknown as ConduitGrpcSdk & { authorization?: unknown };
const handler = TeamsHandler.getInstance(grpcSdk);

function request(userId: string, params: Record<string, unknown>) {
  return {
    request: {
      context: { user: { _id: userId, name: userId } },
      params,
      urlParams: {},
      queryParams: {},
    },
  } as any;
}

beforeEach(() => {
  for (const name of Object.keys(tables)) {
    tables[name].length = 0;
  }
  ConfigController.getInstance().config = {
    teams: {
      invites: { enabled: true, sendEmail: false, inviteUrl: 'http://invite' },
      allowAddWithoutInvite: true,
    },
    userData: { protectedFields: ['role'] },
  };
  table('Team').push({ _id: TEAM, name: 'Team 1', isDefault: false });
  table('User').push(
    { _id: 'owner', active: true },
    { _id: 'editor', active: true },
    { _id: 'target', active: true },
  );
});

describe('persistentInvite', () => {
  it('rejects a caller who is not an owner of the team', async () => {
    const authz = setAuthorization(grpcSdk, []);
    authz.relations.push({ subject: 'User:editor', resource, relation: 'member' });
    await assert.rejects(
      handler.persistentInvite(request('editor', { teamId: TEAM, role: 'member' })),
      { conduitCode: 'TEAM_PERMISSION_DENIED' },
    );
    assert.equal(table('Token').length, 0);
  });

  it('creates an invitation for an owner', async () => {
    const authz = setAuthorization(grpcSdk, ['deleteOwners']);
    authz.relations.push({ subject: 'User:owner', resource, relation: 'owner' });
    const token = await handler.persistentInvite(
      request('owner', { teamId: TEAM, role: 'member' }),
    );
    assert.equal(typeof token, 'string');
    assert.equal(table('Token').length, 1);
  });

  it('rejects a role that is not a team relation', async () => {
    const authz = setAuthorization(grpcSdk, ['deleteOwners']);
    authz.relations.push({ subject: 'User:owner', resource, relation: 'owner' });
    await assert.rejects(
      handler.persistentInvite(request('owner', { teamId: TEAM, role: 'superuser' })),
      { conduitCode: 'REQUEST_INVALID' },
    );
  });
});

describe('invitation userData', () => {
  it('rejects protected and built-in fields at creation', async () => {
    const authz = setAuthorization(grpcSdk, ['invite', 'deleteOwners']);
    authz.relations.push({ subject: 'User:owner', resource, relation: 'owner' });
    for (const userData of [
      { role: 'admin' },
      { email: 'x@example.com' },
      { $set: {} },
    ]) {
      await assert.rejects(
        handler.persistentInvite(
          request('owner', { teamId: TEAM, role: 'member', userData }),
        ),
        { conduitCode: 'USER_DATA_INVALID' },
      );
      await assert.rejects(
        handler.userInvite(request('owner', { teamId: TEAM, role: 'member', userData })),
        { conduitCode: 'USER_DATA_INVALID' },
      );
    }
    assert.equal(table('Token').length, 0);
  });

  it('accepts extension fields', async () => {
    const authz = setAuthorization(grpcSdk, ['invite', 'deleteOwners']);
    authz.relations.push({ subject: 'User:owner', resource, relation: 'owner' });
    const token = await handler.persistentInvite(
      request('owner', { teamId: TEAM, role: 'member', userData: { nickname: 'n' } }),
    );
    assert.equal(typeof token, 'string');
  });
});

describe('persistentInvite inherited ownership', () => {
  it('creates an invitation for an owner through a parent team', async () => {
    setAuthorization(grpcSdk, ['deleteOwners']);
    const token = await handler.persistentInvite(
      request('owner', { teamId: TEAM, role: 'member' }),
    );
    assert.equal(typeof token, 'string');
  });
});

describe('deletePersistentInvitation', () => {
  it('rejects a caller who is not an owner of the team', async () => {
    const authz = setAuthorization(grpcSdk, []);
    authz.relations.push({ subject: 'User:editor', resource, relation: 'member' });
    table('Token').push(invitation('tok'));
    await assert.rejects(
      handler.deletePersistentInvitation(
        request('editor', { teamId: TEAM, invitationToken: 'tok' }),
      ),
      { conduitCode: 'TEAM_PERMISSION_DENIED' },
    );
    assert.equal(table('Token').length, 1);
  });

  it('deletes the invitation for an owner', async () => {
    const authz = setAuthorization(grpcSdk, ['deleteOwners']);
    authz.relations.push({ subject: 'User:owner', resource, relation: 'owner' });
    table('Token').push(invitation('tok'));
    const result = await handler.deletePersistentInvitation(
      request('owner', { teamId: TEAM, invitationToken: 'tok' }),
    );
    assert.equal(result, 'Invitation token deleted');
    assert.equal(table('Token').length, 0);
  });
});

describe('userInvite role checks', () => {
  it('rejects granting the owner role to a caller who can invite but is not an owner', async () => {
    setAuthorization(grpcSdk, ['invite']);
    await assert.rejects(
      handler.userInvite(request('editor', { teamId: TEAM, role: 'owner' })),
      { conduitCode: 'TEAM_PERMISSION_DENIED' },
    );
    assert.equal(table('Token').length, 0);
  });

  it('lets an owner grant the owner role', async () => {
    const authz = setAuthorization(grpcSdk, ['invite', 'deleteOwners']);
    authz.relations.push({ subject: 'User:owner', resource, relation: 'owner' });
    const token = await handler.userInvite(
      request('owner', { teamId: TEAM, role: 'owner' }),
    );
    assert.equal(typeof token, 'string');
    assert.equal(table('Token')[0].data.role, 'owner');
  });

  it('lets an owner through a parent team grant the owner role', async () => {
    // no direct relation on the team; ownership is inherited via the parent team
    setAuthorization(grpcSdk, ['invite', 'deleteOwners']);
    const token = await handler.userInvite(
      request('owner', { teamId: TEAM, role: 'owner' }),
    );
    assert.equal(table('Token')[0].data.role, 'owner');
    assert.equal(typeof token, 'string');
  });

  it('lets an invite-permitted non-owner invite with a non-owner role', async () => {
    setAuthorization(grpcSdk, ['invite']);
    const token = await handler.userInvite(
      request('editor', { teamId: TEAM, role: 'readAll' }),
    );
    assert.equal(typeof token, 'string');
    assert.equal(table('Token')[0].data.role, 'readAll');
  });

  it('rejects a role outside the team relations', async () => {
    const authz = setAuthorization(grpcSdk, ['invite']);
    authz.relations.push({ subject: 'User:owner', resource, relation: 'owner' });
    await assert.rejects(
      handler.userInvite(request('owner', { teamId: TEAM, role: 'admin' })),
      { conduitCode: 'REQUEST_INVALID' },
    );
  });
});

describe('modifyMembersRoles', () => {
  it('rejects granting the owner role to a non-owner editor, and writes nothing', async () => {
    const authz = setAuthorization(grpcSdk, ['edit']);
    authz.relations.push({ subject: 'User:target', resource, relation: 'member' });
    await assert.rejects(
      handler.modifyMembersRoles(
        request('editor', { teamId: TEAM, members: ['target'], role: 'owner' }),
      ),
      { conduitCode: 'TEAM_PERMISSION_DENIED' },
    );
    assert.deepEqual(
      authz.relations.map(r => r.relation),
      ['member'],
    );
  });

  it('rejects changing an existing owner without deleteOwners, and writes nothing', async () => {
    const authz = setAuthorization(grpcSdk, ['edit']);
    authz.relations.push({ subject: 'User:target', resource, relation: 'owner' });
    await assert.rejects(
      handler.modifyMembersRoles(
        request('editor', { teamId: TEAM, members: ['target'], role: 'member' }),
      ),
      { conduitCode: 'TEAM_PERMISSION_DENIED' },
    );
    assert.deepEqual(
      authz.relations.map(r => r.relation),
      ['owner'],
    );
  });

  it('lets an owner with deleteOwners change an existing owner', async () => {
    const authz = setAuthorization(grpcSdk, ['edit', 'deleteOwners']);
    authz.relations.push({ subject: 'User:owner', resource, relation: 'owner' });
    authz.relations.push({ subject: 'User:target', resource, relation: 'owner' });
    await handler.modifyMembersRoles(
      request('owner', { teamId: TEAM, members: ['target'], role: 'member' }),
    );
    assert.deepEqual(
      authz.relations.filter(r => r.subject === 'User:target').map(r => r.relation),
      ['member'],
    );
  });

  it('lets an owner grant a member the owner role', async () => {
    const authz = setAuthorization(grpcSdk, ['edit', 'deleteOwners']);
    authz.relations.push({ subject: 'User:owner', resource, relation: 'owner' });
    authz.relations.push({ subject: 'User:target', resource, relation: 'member' });
    await handler.modifyMembersRoles(
      request('owner', { teamId: TEAM, members: ['target'], role: 'owner' }),
    );
    assert.deepEqual(
      authz.relations.filter(r => r.subject === 'User:target').map(r => r.relation),
      ['owner'],
    );
  });

  it('writes the new role before removing the old one', async () => {
    const authz = setAuthorization(grpcSdk, ['edit', 'deleteOwners']);
    authz.relations.push({ subject: 'User:target', resource, relation: 'member' });
    await handler.modifyMembersRoles(
      request('owner', { teamId: TEAM, members: ['target'], role: 'editAll' }),
    );
    assert.deepEqual(authz.calls, ['create:editAll', 'delete:member']);
  });

  it('keeps the current role when writing the new one fails', async () => {
    const authz = setAuthorization(grpcSdk, ['edit', 'deleteOwners']);
    authz.relations.push({ subject: 'User:target', resource, relation: 'member' });
    authz.failCreate = true;
    await assert.rejects(
      handler.modifyMembersRoles(
        request('owner', { teamId: TEAM, members: ['target'], role: 'editAll' }),
      ),
    );
    assert.deepEqual(
      authz.relations.map(r => r.relation),
      ['member'],
    );
  });

  it('rejects a role outside the team relations', async () => {
    const authz = setAuthorization(grpcSdk, ['edit']);
    authz.relations.push({ subject: 'User:owner', resource, relation: 'owner' });
    await assert.rejects(
      handler.modifyMembersRoles(
        request('owner', { teamId: TEAM, members: ['target'], role: 'root' }),
      ),
      { conduitCode: 'REQUEST_INVALID' },
    );
  });
});

describe('addUserToTeam invitation checks', () => {
  function storeInvite(role: string, inviter?: string) {
    table('Token').push({
      _id: 'tok-inv',
      tokenType: 'TEAM_INVITE_TOKEN',
      token: 'inv',
      data: { teamId: TEAM, role },
      ...(inviter ? { user: inviter } : {}),
    });
  }
  const invitee = { _id: 'target' } as any;
  // addUserToTeam is a no-op until the handler has been validated
  const state = handler as unknown as { initialized: boolean };
  beforeEach(() => {
    state.initialized = true;
  });
  afterEach(() => {
    state.initialized = false;
  });

  it('rejects an invitation whose stored role is not a team relation', async () => {
    setAuthorization(grpcSdk, []);
    storeInvite('root', 'editor');
    await assert.rejects(handler.addUserToTeam(invitee, 'inv'), {
      conduitCode: 'REQUEST_INVALID',
    });
  });

  it('rejects an owner invitation issued by a user who cannot grant that role', async () => {
    const authz = setAuthorization(grpcSdk, ['invite']);
    storeInvite('owner', 'editor');
    await assert.rejects(handler.addUserToTeam(invitee, 'inv'), {
      conduitCode: 'TEAM_PERMISSION_DENIED',
    });
    assert.deepEqual(authz.relations, []);
  });

  it('accepts an owner invitation issued by an owner', async () => {
    const authz = setAuthorization(grpcSdk, ['deleteOwners']);
    storeInvite('owner', 'owner');
    await handler.addUserToTeam(invitee, 'inv');
    assert.deepEqual(
      authz.relations.map(r => r.relation),
      ['owner'],
    );
  });

  it('accepts an owner invitation with no inviter (issued by an admin)', async () => {
    const authz = setAuthorization(grpcSdk, []);
    storeInvite('owner');
    await handler.addUserToTeam(invitee, 'inv');
    assert.deepEqual(
      authz.relations.map(r => r.relation),
      ['owner'],
    );
  });
});

describe('getUserInvites', () => {
  function storeEmailInvite(email: string) {
    table('Token').push({
      _id: 'tok-mail',
      tokenType: 'TEAM_INVITE_TOKEN',
      token: 'mail',
      data: { teamId: TEAM, role: 'member', email },
    });
    // an invitation without an address is never listed
    table('Token').push({
      _id: 'tok-open',
      tokenType: 'TEAM_INVITE_TOKEN',
      token: 'open',
      data: { teamId: TEAM, role: 'member' },
    });
  }
  function userRequest(user: Record<string, unknown>) {
    return { request: { context: { user }, params: {} } } as any;
  }

  it('returns no invitations for a user without an email, without querying', async () => {
    storeEmailInvite('a@example.com');
    let queried = false;
    const original = Token.getInstance().findMany;
    Token.getInstance().findMany = (async (...args: unknown[]) => {
      queried = true;
      return (original as any).apply(Token.getInstance(), args);
    }) as any;
    try {
      const result: any = await handler.getUserInvites(userRequest({ _id: 'x' }));
      assert.deepEqual(result, { invites: [] });
      assert.equal(queried, false);
    } finally {
      Token.getInstance().findMany = original;
    }
  });

  it('returns no invitations for an unverified email', async () => {
    storeEmailInvite('a@example.com');
    const result: any = await handler.getUserInvites(
      userRequest({ _id: 'x', email: 'a@example.com', isVerified: false }),
    );
    assert.deepEqual(result, { invites: [] });
  });

  it('lists invitations for a verified email', async () => {
    storeEmailInvite('a@example.com');
    const result: any = await handler.getUserInvites(
      userRequest({ _id: 'x', email: 'a@example.com', isVerified: true }),
    );
    assert.deepEqual(
      result.invites.map((i: any) => i.invitationToken),
      ['mail'],
    );
  });
});

describe('invitation email matching', () => {
  const state = handler as unknown as { initialized: boolean };
  beforeEach(() => {
    state.initialized = true;
  });
  afterEach(() => {
    state.initialized = false;
  });
  function storeEmailInvite() {
    table('Token').push({
      _id: 'tok-inv',
      tokenType: 'TEAM_INVITE_TOKEN',
      token: 'inv',
      data: { teamId: TEAM, role: 'member', email: 'a@example.com' },
    });
  }

  it('does not mark a different email as verified, even when mismatches may join', async () => {
    storeEmailInvite();
    ConfigController.getInstance().config.teams.allowEmailMismatchForInvites = true;
    assert.equal(await handler.verifyUserViaInvitation('inv', 'b@example.com'), false);
    assert.equal(await handler.verifyUserViaInvitation('inv', 'a@example.com'), true);
  });

  it('rejects an unverified account holding the invited email', async () => {
    setAuthorization(grpcSdk, []);
    storeEmailInvite();
    await assert.rejects(
      handler.addUserToTeam(
        { _id: 'target', email: 'a@example.com', isVerified: false } as any,
        'inv',
      ),
      { conduitCode: 'TEAM_INVITE_EMAIL_MISMATCH' },
    );
  });

  it('accepts an unverified account holding the invited email when mismatches may join', async () => {
    const authz = setAuthorization(grpcSdk, []);
    storeEmailInvite();
    ConfigController.getInstance().config.teams.allowEmailMismatchForInvites = true;
    await handler.addUserToTeam(
      { _id: 'target', email: 'a@example.com', isVerified: false } as any,
      'inv',
    );
    assert.equal(authz.relations.length, 1);
  });

  it('accepts a verified account holding the invited email', async () => {
    const authz = setAuthorization(grpcSdk, []);
    storeEmailInvite();
    await handler.addUserToTeam(
      { _id: 'target', email: 'a@example.com', isVerified: true } as any,
      'inv',
    );
    assert.equal(authz.relations.length, 1);
  });

  it('rejects a different email unless mismatches are allowed', async () => {
    setAuthorization(grpcSdk, []);
    storeEmailInvite();
    await assert.rejects(
      handler.addUserToTeam(
        { _id: 'target', email: 'b@example.com', isVerified: true } as any,
        'inv',
      ),
      { conduitCode: 'TEAM_INVITE_EMAIL_MISMATCH' },
    );
  });
});

describe('invitation deletion', () => {
  it('does not delete another invitation when no email is given', async () => {
    setAuthorization(grpcSdk, ['invite']);
    table('Token').push({
      _id: 'tok-mail',
      tokenType: 'TEAM_INVITE_TOKEN',
      token: 'mail',
      data: { teamId: TEAM, role: 'member', email: 'a@example.com' },
    });
    let deletes = 0;
    const original = Token.getInstance().deleteOne;
    Token.getInstance().deleteOne = (async (...args: unknown[]) => {
      deletes++;
      return (original as any).apply(Token.getInstance(), args);
    }) as any;
    try {
      await handler.deleteInvitation({
        request: {
          context: { user: { _id: 'owner' } },
          params: {},
          urlParams: { teamId: TEAM },
          queryParams: {},
        },
      } as any);
      assert.equal(deletes, 0);
      assert.equal(
        table('Token').some(t => t._id === 'tok-mail'),
        true,
      );
    } finally {
      Token.getInstance().deleteOne = original;
    }
  });
});

describe('removeTeamMembers owner detection', () => {
  it('treats a member holding owner among several relations as an owner', async () => {
    const authz = setAuthorization(grpcSdk, ['edit']);
    authz.relations.push(
      { subject: 'User:target', resource, relation: 'member' },
      { subject: 'User:target', resource, relation: 'owner' },
    );
    await assert.rejects(
      handler.removeTeamMembers(request('editor', { teamId: TEAM, members: ['target'] })),
      { conduitCode: 'TEAM_MEMBER_REMOVAL_DENIED' },
    );
    assert.equal(authz.relations.length, 2);
  });
});

describe('team list paging', () => {
  it('caps the page size and falls back to the default', async () => {
    setAuthorization(grpcSdk, ['viewMembers']);
    const seen: { skip?: number; limit?: number }[] = [];
    (grpcSdk.authorization as any).findRelation = async (q: any) => {
      seen.push({ skip: q.skip, limit: q.limit });
      return { relations: [], count: 0 };
    };
    const teamsRequest = (params: Record<string, unknown>) => request('owner', params);
    await handler.getUserTeams(teamsRequest({ limit: 10000, skip: -5 }));
    await handler.getUserTeams(teamsRequest({ limit: 0 }));
    await handler.getUserTeams(teamsRequest({ limit: Number.NaN, skip: Number.NaN }));
    await handler.getUserTeams(teamsRequest({ limit: 40, skip: 3 }));
    assert.deepEqual(seen, [
      { skip: 0, limit: 100 },
      { skip: 0, limit: 25 },
      { skip: 0, limit: 25 },
      { skip: 3, limit: 40 },
    ]);
  });
});

describe('deleteUserTeamRelations', () => {
  it('tries every team and then reports the failure', async () => {
    setAuthorization(grpcSdk, []);
    const tried: string[] = [];
    (grpcSdk.authorization as any).deleteAllRelations = async (sides: any) => {
      tried.push(sides.resource);
      if (sides.resource === 'Team:t1') throw new Error('authorization failed');
    };
    await assert.rejects(
      deleteUserTeamRelations(grpcSdk, 'member', ['t1', 't2']),
      /authorization failed/,
    );
    assert.deepEqual(tried, ['Team:t1', 'Team:t2']);
  });
});

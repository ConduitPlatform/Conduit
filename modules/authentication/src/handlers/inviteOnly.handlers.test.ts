import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ConduitGrpcSdk,
  GrpcError,
  ParsedRouterRequest,
} from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import convict from 'convict';
import AppConfigSchema from '../config/index.js';
import { LocalHandlers } from './local.js';
import { MetamaskHandlers } from './metamask.js';
import { registerOAuthUser } from './oauth2/utils/registerOAuthUser.js';
import { resolveRealmFromSlug } from './realmRequest.js';
import { TeamsHandler } from './team.js';
import { RealmMembership, RealmSettings, Team, Token, User } from '../models/index.js';
import { TokenType } from '../constants/index.js';
import { createFakeDatabase, Doc } from '../utils/fakeDatabase.testutil.js';

const { table, tables, database } = createFakeDatabase();
RealmMembership.getInstance(database);
RealmSettings.getInstance(database);
Team.getInstance(database);
Token.getInstance(database);
User.getInstance(database);

const grpcSdk = {
  database,
  authorization: {
    createRelation: async () => {},
    findRelation: async () => ({ relations: [], count: 0 }),
    can: async () => ({ allow: true }),
  },
  bus: { publish: () => {} },
  isAvailable: (name: string) => name === 'authorization',
} as unknown as ConduitGrpcSdk;

(TeamsHandler.getInstance(grpcSdk) as unknown as { initialized: boolean }).initialized =
  true;

/** Global level: the teams setting decides. Realm level: the realm's override does. */
const LEVELS = [
  { level: 'global', realm: undefined },
  { level: 'realm', realm: 'acme' },
];
const NO_TOKEN = [
  { name: 'no invitation token', token: undefined },
  { name: 'an empty invitation token', token: '' },
];
const INVITE = 'invite-token';

function setUp(level: string, inviteOnly: boolean) {
  for (const key of Object.keys(tables)) tables[key] = [];
  const config = convict(AppConfigSchema).getProperties() as Doc;
  config.local.verification.send_email = false;
  config.metamask.enabled = true;
  Object.assign(config.teams, {
    enabled: true,
    // at realm level the global setting says the opposite, so only the realm's counts
    allowRegistrationWithoutInvite: level === 'global' ? !inviteOnly : inviteOnly,
  });
  Object.assign(config.teams.realms, { enabled: level === 'realm', cacheTtlMs: 0 });
  ConfigController.getInstance().config = config;

  table('Team').push({ _id: 'team-1' });
  table('Team').push({ _id: 'realm-1', realm: { enabled: true, slug: 'acme' } });
  table('RealmSettings').push({
    _id: 'settings-1',
    team: 'realm-1',
    active: true,
    registration: { allowWithoutInvite: !inviteOnly },
    strategies: { local: { enabled: true }, metamask: { enabled: true } },
  });
  table('Token').push({
    _id: 'token-1',
    token: INVITE,
    tokenType: TokenType.TEAM_INVITE_TOKEN,
    data: { teamId: 'team-1', role: 'member' },
  });
}

const invitationRequired = (error: unknown) => {
  assert.ok(error instanceof GrpcError);
  assert.match(error.message, /"conduitCode":"INVITATION_REQUIRED"/);
  return true;
};

async function registerLocal(realm: string | undefined, invitationToken?: string) {
  await new LocalHandlers(grpcSdk).register(
    {
      request: {
        params: {
          email: 'ada@example.com',
          password: 'good',
          invitationToken,
          realm,
        },
        context: { clientId: 'web' },
      },
    } as unknown as ParsedRouterRequest,
    () => {},
  );
}

async function registerOAuth(realm: string | undefined, invitationToken?: string) {
  await registerOAuthUser(grpcSdk, {
    mode: 'both',
    invitationToken,
    realmCtx: await resolveRealmFromSlug(realm),
    email: 'ada@example.com',
    userFields: {},
    isVerified: true,
  });
}

for (const [flow, register] of [
  ['LocalHandlers.register', registerLocal],
  ['registerOAuthUser', registerOAuth],
] as const) {
  describe(`${flow} with invitations`, () => {
    for (const { level, realm } of LEVELS) {
      for (const { name, token } of NO_TOKEN) {
        it(`${level} invite-only: refuses ${name} and creates no user`, async () => {
          setUp(level, true);
          await assert.rejects(register(realm, token), invitationRequired);
          assert.equal(table('User').length, 0);
        });

        it(`${level} open registration: accepts ${name}`, async () => {
          setUp(level, false);
          await register(realm, token);
          assert.equal(table('User').length, 1);
        });
      }

      it(`${level} invite-only: accepts a valid invitation token`, async () => {
        setUp(level, true);
        await register(realm, INVITE);
        assert.equal(table('User').length, 1);
      });
    }
  });
}

describe('MetamaskHandlers.getNonce with invitations', () => {
  const address = '0x' + 'a'.repeat(40);
  const getNonce = (realm: string | undefined) =>
    new MetamaskHandlers(grpcSdk).getNonce({
      request: { params: { ethPublicAddress: address, realm }, context: {} },
    } as unknown as ParsedRouterRequest);

  for (const { level, realm } of LEVELS) {
    it(`${level} invite-only: refuses a new wallet and creates no user`, async () => {
      setUp(level, true);
      await assert.rejects(getNonce(realm), invitationRequired);
      assert.equal(table('User').length, 0);
    });

    it(`${level} invite-only: still serves an existing wallet its nonce`, async () => {
      setUp(level, true);
      table('User').push({
        _id: 'user-1',
        metamask: { ethPublicAddress: address, nonce: 'stored-nonce' },
        ...(realm ? { homeRealm: 'realm-1' } : {}),
      });
      assert.deepEqual(await getNonce(realm), { nonce: 'stored-nonce' });
      assert.equal(table('User').length, 1);
    });

    it(`${level} open registration: registers a new wallet`, async () => {
      setUp(level, false);
      await getNonce(realm);
      assert.equal(table('User').length, 1);
    });
  }
});

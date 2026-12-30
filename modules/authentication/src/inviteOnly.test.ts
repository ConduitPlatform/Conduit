import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import { LocalHandlers } from './handlers/local.js';
import { MetamaskHandlers } from './handlers/metamask.js';
import { OAuth2 } from './handlers/oauth2/OAuth2.js';
import { User } from './models/index.js';

const log = () => {};
Object.defineProperty(ConduitGrpcSdk, 'Logger', {
  value: { log, info: log, warn: log, error: log },
});

describe('registration when an invitation is required', () => {
  let created: any[];
  const setTeams = (teams: object) =>
    (ConfigController.getInstance().config = {
      teams,
      metamask: { enabled: true },
    } as any);

  beforeEach(() => {
    created = [];
    setTeams({ enabled: true, allowRegistrationWithoutInvite: false });
    (User as any)._instance = {
      findOne: async () => null,
      create: async (user: object) => {
        created.push(user);
        return user;
      },
    };
  });

  for (const invitationToken of ['', undefined]) {
    const given = invitationToken === '' ? 'an empty token' : 'no token';

    it(`refuses a local registration with ${given}`, async () => {
      const call: any = {
        request: {
          params: { email: 'new@example.com', password: 'x', invitationToken },
          context: {},
        },
      };
      await assert.rejects(
        LocalHandlers.prototype.register.call({} as any, call, log),
        /INVITATION_REQUIRED/,
      );
      assert.deepEqual(created, []);
    });

    it(`refuses an OAuth registration with ${given}`, async () => {
      await assert.rejects(
        OAuth2.prototype.createOrUpdateUser.call(
          { providerName: 'google', settings: { accountLinking: true } } as any,
          { id: '1' } as any,
          invitationToken,
        ),
        /Registration requires invitation/,
      );
      assert.deepEqual(created, []);
    });
  }

  const nonce = () =>
    MetamaskHandlers.prototype.getNonce.call(
      {} as any,
      { request: { params: { ethPublicAddress: '0xAB' } } } as any,
    );

  it('registers no wallet', async () => {
    await assert.rejects(nonce(), /Registration requires invitation/);
    assert.deepEqual(created, []);
  });

  it('keeps answering a wallet that is registered already', async () => {
    (User as any)._instance.findOne = async () => ({ metamask: { nonce: 'n' } });
    assert.deepEqual(await nonce(), { nonce: 'n' });
  });

  it('registers wallets when no invitation is needed', async () => {
    for (const teams of [
      { enabled: false, allowRegistrationWithoutInvite: false },
      { enabled: true, allowRegistrationWithoutInvite: true },
    ]) {
      setTeams(teams);
      assert.ok((await nonce()).nonce);
    }
    assert.equal(created.length, 2);
  });
});

import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ConduitGrpcSdk, DatabaseProvider, GrpcError } from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import { status } from '@grpc/grpc-js';
import { LocalHandlers } from './local.js';
import { TokenProvider } from './tokenProvider.js';
import { Token, User } from '../models/index.js';
import { TokenType } from '../constants/index.js';
import { emailCodeKeys } from './verificationCode.logic.js';

type Doc = Record<string, any>;

const tables: Record<string, Doc[]> = { Token: [], User: [] };
const database = {
  async findOne(name: string, query: Doc) {
    return (
      tables[name].find(doc =>
        Object.entries(query).every(([key, value]) => doc[key] === value),
      ) ?? null
    );
  },
  async findByIdAndUpdate(name: string, id: string, update: Doc) {
    const doc = tables[name].find(d => d._id === id)!;
    Object.assign(doc, update);
    return doc;
  },
  async deleteOne(name: string, query: Doc) {
    tables[name] = tables[name].filter(
      doc => !Object.entries(query).every(([key, value]) => doc[key] === value),
    );
    return { deletedCount: 1 };
  },
} as unknown as DatabaseProvider;
Token.getInstance(database);
User.getInstance(database);

const issued: { clientId: string; userId: string; isVerified: boolean }[] = [];
(TokenProvider as unknown as { getInstance: () => unknown }).getInstance = () => ({
  provideUserTokens: async (options: {
    user: { _id: string; isVerified: boolean };
    clientId: string;
  }) => {
    issued.push({
      clientId: options.clientId,
      userId: options.user._id,
      isVerified: options.user.isVerified,
    });
    return { result: { accessToken: 'access', refreshToken: 'refresh' } };
  },
});

const store = new Map<string, string>();
function createHandlers() {
  const grpcSdk = {
    state: {
      getKey: async (key: string) => store.get(key) ?? null,
      consumeKeyIfMatches: async (key: string, _attempts: string, value: string) => {
        if (store.get(key) !== value) return false;
        store.delete(key);
        return true;
      },
    },
    database: {
      withOptionalTransaction: async (fn: (db: unknown) => unknown) => fn(database),
    },
    bus: { publish: () => undefined },
  } as unknown as ConduitGrpcSdk;
  return new LocalHandlers(grpcSdk);
}

function call(code: string) {
  return {
    request: {
      params: { email: 'User@Example.com', code },
      context: { clientId: 'web' },
    },
  } as any;
}

function setConfig(loginOnVerify: boolean) {
  ConfigController.getInstance().config = {
    local: {
      enabled: true,
      verification: { method: 'code', login_on_verify: loginOnVerify },
    },
    teams: { enabled: false },
  };
}

const { codeKey } = emailCodeKeys('user@example.com');

describe('LocalHandlers.verifyEmailWithCode', () => {
  beforeEach(() => {
    tables.User = [
      { _id: 'user-1', email: 'user@example.com', isVerified: false, isAnonymous: false },
    ];
    tables.Token = [
      { _id: 'token-1', tokenType: TokenType.VERIFICATION_TOKEN, user: 'user-1' },
    ];
    store.clear();
    issued.length = 0;
    setConfig(false);
  });

  it("returns 'OK' without a session when login_on_verify is off", async () => {
    store.set(codeKey, '1234');
    assert.equal(await createHandlers().verifyEmailWithCode(call('1234')), 'OK');
    assert.equal(tables.User[0].isVerified, true);
    assert.equal(issued.length, 0);
  });

  it('returns the tokens of a new session when login_on_verify is on', async () => {
    setConfig(true);
    store.set(codeKey, '1234');
    const result = await createHandlers().verifyEmailWithCode(call('1234'));
    assert.deepEqual(result, {
      result: { accessToken: 'access', refreshToken: 'refresh' },
    });
    assert.deepEqual(issued, [{ clientId: 'web', userId: 'user-1', isVerified: true }]);
    assert.equal(tables.User[0].isVerified, true);
  });

  it('does not issue tokens for a wrong code', async () => {
    setConfig(true);
    store.set(codeKey, '1234');
    await assert.rejects(
      () => createHandlers().verifyEmailWithCode(call('9999')),
      (err: unknown) => err instanceof GrpcError && err.code === status.INVALID_ARGUMENT,
    );
    assert.equal(issued.length, 0);
    assert.equal(tables.User[0].isVerified, false);
  });

  it('answers an expired code differently from a wrong one', async () => {
    await assert.rejects(
      () => createHandlers().verifyEmailWithCode(call('1234')),
      (err: unknown) =>
        err instanceof GrpcError && err.code === status.FAILED_PRECONDITION,
    );
  });
});

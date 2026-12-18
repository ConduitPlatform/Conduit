import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ConduitGrpcSdk, Email, getConduitCode } from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import { Token, User } from '../models/index.js';
import { TokenType } from '../constants/index.js';
import { errors } from '../errors.js';
import { createFakeDatabase, Doc } from '../utils/fakeDatabase.testutil.js';
import { sendEmailVerification } from './emailVerification.js';
import { EMAIL_CODE_TTL_MS, emailCodeKeys } from './verificationCode.logic.js';

const { table, tables, database } = createFakeDatabase();
Token.getInstance(database);
User.getInstance(database);

const user = { _id: 'user-1', email: 'user@example.com' } as User;
const { codeKey, attemptsKey } = emailCodeKeys(user.email);

/** In-memory state store; like Redlock with no retries, a held lock is refused. */
function createState() {
  const keys = new Map<string, { value: string; ttl?: number }>();
  const held = new Set<string>();
  const lockedResources: string[] = [];
  const state = {
    async setKey(key: string, value: string, ttl?: number) {
      keys.set(key, { value, ttl });
    },
    async clearKey(key: string) {
      keys.delete(key);
    },
    async getKey(key: string) {
      return keys.get(key)?.value ?? null;
    },
    async tryAcquireLock(resource: string) {
      if (held.has(resource)) return null;
      held.add(resource);
      lockedResources.push(resource);
      return { resource };
    },
    async releaseLock(lock: { resource: string }) {
      held.delete(lock.resource);
    },
  };
  return { state, keys, held, lockedResources };
}

type SentEmail = { template: string; params: Doc };

function createEmail(send?: (sent: SentEmail) => Promise<void>) {
  const sent: SentEmail[] = [];
  const emailModule = {
    async sendEmail(template: string, params: Doc) {
      const email = { template, params };
      if (send) await send(email);
      sent.push(email);
    },
  } as unknown as Email;
  return { emailModule, sent };
}

function sdkWith(state: unknown) {
  return {
    state,
    config: { get: async () => ({ hostUrl: 'https://api.example.com' }) },
  } as unknown as ConduitGrpcSdk;
}

function setMethod(method: 'link' | 'code') {
  ConfigController.getInstance().config = {
    local: { verification: { method } },
    redirectUris: { allowAny: false, whitelistedUris: [] },
  };
}

const conduitCodeOf = (expected: { conduitCode: string }) => (err: unknown) =>
  getConduitCode(err as Error) === expected.conduitCode;

beforeEach(() => {
  for (const key of Object.keys(tables)) tables[key] = [];
});

describe('sendEmailVerification in code mode', () => {
  beforeEach(() => setMethod('code'));

  it('stores the code before the email goes out and clears earlier attempts', async () => {
    const { state, keys, held, lockedResources } = createState();
    await state.setKey(codeKey, '111111', EMAIL_CODE_TTL_MS);
    await state.setKey(attemptsKey, '3');
    let storedWhileSending: string | null = null;
    const { emailModule, sent } = createEmail(async () => {
      storedWhileSending = await state.getKey(codeKey);
    });

    await sendEmailVerification(sdkWith(state), emailModule, user);

    assert.equal(sent.length, 1);
    assert.equal(sent[0].template, 'EmailVerificationWithCode');
    const code = sent[0].params.variables.code;
    assert.match(code, /^\d{6}$/);
    assert.equal(storedWhileSending, code);
    assert.deepEqual(keys.get(codeKey), { value: code, ttl: EMAIL_CODE_TTL_MS });
    assert.equal(keys.has(attemptsKey), false);
    assert.deepEqual(lockedResources, [`${codeKey}:send`]);
    assert.equal(held.size, 0);
    assert.equal(table('Token').length, 1);
    assert.equal(table('Token')[0].tokenType, TokenType.VERIFICATION_TOKEN);
  });

  it('leaves no valid code and no token when the email fails', async () => {
    const { state, keys, held } = createState();
    await state.setKey(codeKey, '111111', EMAIL_CODE_TTL_MS);
    const { emailModule } = createEmail(async () => {
      throw new Error('smtp down');
    });

    await assert.rejects(
      () => sendEmailVerification(sdkWith(state), emailModule, user),
      conduitCodeOf(errors.AUTH_EMAIL_DELIVERY_FAILED),
    );
    assert.equal(keys.has(codeKey), false);
    assert.equal(table('Token').length, 0);
    assert.equal(held.size, 0);
  });

  it('gives up on a send that does not settle and frees the address', async () => {
    const { state, keys, held } = createState();
    const { emailModule } = createEmail(() => new Promise<void>(() => undefined));

    await assert.rejects(
      () => sendEmailVerification(sdkWith(state), emailModule, user, undefined, 10),
      conduitCodeOf(errors.AUTH_EMAIL_DELIVERY_FAILED),
    );
    assert.equal(keys.has(codeKey), false);
    assert.equal(table('Token').length, 0);
    assert.equal(held.size, 0);
  });

  it('refuses an overlapping send without touching the running one', async () => {
    const { state, keys } = createState();
    let finishFirst!: () => void;
    let firstStarted!: () => void;
    const started = new Promise<void>(resolve => (firstStarted = resolve));
    const { emailModule, sent } = createEmail(
      () =>
        new Promise<void>(resolve => {
          finishFirst = resolve;
          firstStarted();
        }),
    );
    const sdk = sdkWith(state);

    const first = sendEmailVerification(sdk, emailModule, user);
    await started;
    await assert.rejects(
      () => sendEmailVerification(sdk, emailModule, user),
      conduitCodeOf(errors.VERIFICATION_RESEND_THROTTLED),
    );
    finishFirst();
    await first;

    assert.equal(sent.length, 1);
    assert.equal(keys.get(codeKey)?.value, sent[0].params.variables.code);
    assert.equal(table('Token').length, 1);
  });

  it('accepts the next send once the previous one finished', async () => {
    const { state, keys } = createState();
    const { emailModule, sent } = createEmail();
    const sdk = sdkWith(state);

    await sendEmailVerification(sdk, emailModule, user);
    await sendEmailVerification(sdk, emailModule, user);

    assert.equal(sent.length, 2);
    assert.equal(keys.get(codeKey)?.value, sent[1].params.variables.code);
  });

  it('refuses without a state store before creating the token', async () => {
    const { emailModule, sent } = createEmail();

    await assert.rejects(
      () => sendEmailVerification(sdkWith(null), emailModule, user),
      conduitCodeOf(errors.VERIFICATION_UNAVAILABLE),
    );
    assert.equal(sent.length, 0);
    assert.equal(table('Token').length, 0);
  });
});

describe('sendEmailVerification in link mode', () => {
  beforeEach(() => setMethod('link'));

  it('emails the link and needs no state store', async () => {
    const { emailModule, sent } = createEmail();

    await sendEmailVerification(sdkWith(null), emailModule, user);

    assert.equal(sent.length, 1);
    assert.equal(sent[0].template, 'EmailVerification');
    const token = table('Token')[0].token;
    assert.equal(
      sent[0].params.variables.link,
      `https://api.example.com/hook/authentication/verify-email/${token}`,
    );
  });

  it('reports a failed send as a delivery error and removes the token', async () => {
    const { emailModule } = createEmail(async () => {
      throw new Error('smtp down');
    });

    await assert.rejects(
      () => sendEmailVerification(sdkWith(null), emailModule, user),
      conduitCodeOf(errors.AUTH_EMAIL_DELIVERY_FAILED),
    );
    assert.equal(table('Token').length, 0);
  });
});

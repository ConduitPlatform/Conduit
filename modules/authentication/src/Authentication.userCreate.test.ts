import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseProvider } from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import { status } from '@grpc/grpc-js';
import Authentication from './Authentication.js';
import { Token, User } from './models/index.js';
import { TeamsHandler } from './handlers/team.js';
import { emailCodeKeys } from './handlers/verificationCode.logic.js';

type Doc = Record<string, any>;
const tables: Record<string, Doc[]> = { Token: [], User: [] };
let nextId = 0;
const database = {
  async findOne(name: string, query: Doc) {
    return (
      tables[name].find(doc =>
        Object.entries(query).every(([key, value]) => doc[key] === value),
      ) ?? null
    );
  },
  async create(name: string, doc: Doc) {
    const row = { _id: `${name}-${++nextId}`, ...doc };
    tables[name].push(row);
    return row;
  },
} as unknown as DatabaseProvider;
Token.getInstance(database);
User.getInstance(database);

const sent: { template: string; email: string; variables: Doc }[] = [];
const store = new Map<string, unknown>();
let failMail = false;

function createModule() {
  // addUserToDefault is a no-op until the teams handler is initialised
  TeamsHandler.getInstance({} as any);
  // the constructor needs a running Conduit; userCreate only uses grpcSdk
  const module = Object.create(Authentication.prototype) as any;
  Object.defineProperty(module, 'grpcSdk', {
    value: {
      isAvailable: (name: string) => name === 'email',
      emailProvider: {
        sendEmail: async (template: string, params: Doc) => {
          if (failMail) throw new Error('mail down');
          sent.push({ template, email: params.email, variables: params.variables });
        },
      },
      config: { get: async () => ({ hostUrl: 'https://api.example.com' }) },
      state: {
        clearKey: async (key: string) => void store.delete(key),
        setKey: async (key: string, value: unknown) => void store.set(key, value),
      },
    },
  });
  return module as Authentication;
}

function create(module: Authentication) {
  return new Promise<{ err: any; res: any }>(resolve => {
    module.userCreate(
      {
        request: { email: 'New@Example.com', password: 'pw-12345', verify: true },
      } as any,
      (err: any, res: any) => resolve({ err, res }),
    );
  });
}

function setConfig(method: 'link' | 'code') {
  ConfigController.getInstance().config = {
    local: { enabled: true, verification: { required: true, send_email: true, method } },
    teams: { enabled: false },
    emailRestrictions: { enabled: false },
  };
}

describe('Authentication.userCreate verification email', () => {
  beforeEach(() => {
    tables.User = [];
    tables.Token = [];
    sent.length = 0;
    store.clear();
    failMail = false;
  });

  it('emails the code template and stores the code in code mode', async () => {
    setConfig('code');
    const { err } = await create(createModule());
    assert.equal(err, null);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].template, 'EmailVerificationWithCode');
    assert.equal(sent[0].email, 'new@example.com');
    assert.match(sent[0].variables.code, /^\d{4}$/);
    assert.equal('hashedPassword' in sent[0].variables.user, false);
    assert.equal(
      store.get(emailCodeKeys('new@example.com').codeKey),
      sent[0].variables.code,
    );
    assert.equal(tables.Token.length, 1);
  });

  it('still emails the link template in link mode', async () => {
    setConfig('link');
    const { err } = await create(createModule());
    assert.equal(err, null);
    assert.deepEqual(
      sent.map(s => s.template),
      ['EmailVerification'],
    );
    assert.match(sent[0].variables.link, /\/hook\/authentication\/verify-email\//);
    assert.equal(store.size, 0);
  });

  it('answers AUTH_EMAIL_DELIVERY_FAILED but keeps the user when the send fails', async () => {
    setConfig('code');
    failMail = true;
    const { err } = await create(createModule());
    assert.equal(err.code, status.INTERNAL);
    assert.match(
      String(err.details ?? err.message),
      /AUTH_EMAIL_DELIVERY_FAILED|sending the email/,
    );
    assert.equal(tables.User.length, 1);
    assert.equal(tables.Token.length, 1);
    assert.equal(store.size, 0);
  });
});

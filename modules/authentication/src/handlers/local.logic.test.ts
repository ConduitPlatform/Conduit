import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ConduitGrpcSdk,
  getConduitCode,
  GrpcError,
  ParsedRouterRequest,
} from '@conduitplatform/grpc-sdk';
import { ConfigController, ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import { status } from '@grpc/grpc-js';
import { LocalHandlers } from './local.js';
import { authenticateChecks } from './utils.js';
import { isAccountStateError, issuePasswordReset } from './local.logic.js';
import { AuthUtils } from '../utils/index.js';
import { Token, User } from '../models/index.js';
import { TokenType } from '../constants/index.js';
import { createFakeDatabase, Doc } from '../utils/fakeDatabase.testutil.js';

const { table, tables, database } = createFakeDatabase();
Token.getInstance(database);
User.getInstance(database);

const emails: { template: string; params: Doc }[] = [];
let emailAvailable = true;
const grpcSdk = {
  isAvailable: (name: string) => name === 'email' && emailAvailable,
  emailProvider: {
    sendEmail: async (template: string, params: Doc) => {
      emails.push({ template, params });
    },
  },
} as unknown as ConduitGrpcSdk;

const handlers = new LocalHandlers(grpcSdk);

function codeOf(error: unknown) {
  return error instanceof GrpcError ? error.code : undefined;
}

function call(params: Doc, bodyParams: Doc = params): ParsedRouterRequest {
  return { request: { params, bodyParams } } as ParsedRouterRequest;
}

beforeEach(() => {
  for (const key of Object.keys(tables)) tables[key] = [];
  emails.length = 0;
  emailAvailable = true;
  ConfigController.getInstance().config = {
    local: {
      enabled: true,
      forgot_password_redirect_uri: 'https://app.example/reset',
      verification: { resend_threshold: 60_000 },
    },
    redirectUris: { allowAny: true, whitelistedUris: [] },
    teams: { enabled: false },
  };
});

describe('issuePasswordReset', () => {
  const user = {
    _id: 'user-1',
    email: 'ada@example.com',
    hashedPassword: 'hashed',
    isAnonymous: false,
  } as User;

  it('creates a reset token and emails a link that contains it', async () => {
    await issuePasswordReset(grpcSdk, user, 'https://app.example/reset');
    const token = table('Token')[0];
    assert.equal(token.tokenType, TokenType.PASSWORD_RESET_TOKEN);
    assert.equal(token.user, 'user-1');
    assert.equal(emails.length, 1);
    assert.equal(emails[0].template, 'ForgotPassword');
    assert.equal(emails[0].params.email, 'ada@example.com');
    assert.equal(
      emails[0].params.variables.link,
      `https://app.example/reset?reset_token=${token.token}`,
    );
    assert.equal(emails[0].params.variables.user.hashedPassword, undefined);
  });

  it('refuses anonymous users, users without a password and users without an email', async () => {
    await assert.rejects(
      issuePasswordReset(grpcSdk, { ...user, isAnonymous: true } as User, 'https://app'),
      error => codeOf(error) === status.PERMISSION_DENIED,
    );
    await assert.rejects(
      issuePasswordReset(
        grpcSdk,
        { ...user, hashedPassword: undefined } as User,
        'https://app',
      ),
      error => codeOf(error) === status.PERMISSION_DENIED,
    );
    await assert.rejects(
      issuePasswordReset(
        grpcSdk,
        { ...user, email: undefined } as unknown as User,
        'https://app',
      ),
      error => codeOf(error) === status.FAILED_PRECONDITION,
    );
    assert.equal(table('Token').length, 0);
    assert.equal(emails.length, 0);
  });

  it('keeps the resend threshold and replaces an old token once it has passed', async () => {
    table('Token').push({
      _id: 'old',
      user: 'user-1',
      tokenType: TokenType.PASSWORD_RESET_TOKEN,
      token: 'old-token',
      createdAt: new Date(),
    });
    await assert.rejects(
      issuePasswordReset(grpcSdk, user, 'https://app.example/reset'),
      error => codeOf(error) === status.RESOURCE_EXHAUSTED,
    );
    assert.equal(table('Token').length, 1);
    table('Token')[0].createdAt = new Date(Date.now() - 120_000);
    await issuePasswordReset(grpcSdk, user, 'https://app.example/reset');
    assert.equal(table('Token').length, 1);
    assert.notEqual(table('Token')[0].token, 'old-token');
  });
});

describe('forgotPassword', () => {
  it('still answers with the same message and sends a reset link', async () => {
    table('User').push({
      _id: 'user-1',
      email: 'ada@example.com',
      hashedPassword: 'hashed',
      active: true,
    });
    const result = await handlers.forgotPassword(call({ email: 'Ada@example.com' }, {}));
    assert.equal(
      result,
      'If the email address is valid, a password reset link will be sent to it.',
    );
    assert.equal(table('Token').length, 1);
    assert.equal(table('Token')[0].tokenType, TokenType.PASSWORD_RESET_TOKEN);
    assert.match(emails[0].params.variables.link, /reset_token=/);
    assert.match(emails[0].params.variables.link, /^https:\/\/app\.example\/reset\?/);

    emails.length = 0;
    const missing = await handlers.forgotPassword(call({ email: 'missing@example.com' }));
    assert.equal(missing, result);
    assert.equal(table('Token').length, 1);
    assert.equal(emails.length, 0);
  });
});

const GENERIC_RESET =
  'If the email address is valid, a password reset link will be sent to it.';

describe('account state answers', () => {
  it('answers a reset request the same for guests, passwordless and throttled accounts', async () => {
    table('User').push(
      { _id: 'u-guest', email: 'guest@example.com', isAnonymous: true, active: true },
      { _id: 'u-nopass', email: 'nopass@example.com', active: true },
      {
        _id: 'u-throttled',
        email: 'wait@example.com',
        hashedPassword: 'h',
        active: true,
      },
    );
    table('Token').push({
      _id: 't1',
      user: 'u-throttled',
      tokenType: TokenType.PASSWORD_RESET_TOKEN,
      token: 'x',
      createdAt: new Date(),
    });
    for (const email of ['guest@example.com', 'nopass@example.com', 'wait@example.com']) {
      assert.equal(await handlers.forgotPassword(call({ email }, {})), GENERIC_RESET);
    }
    assert.equal(emails.length, 0);
  });

  it('answers a verification resend the same for unknown and verified accounts', async () => {
    table('User').push(
      { _id: 'u-ok', email: 'ok@example.com', isVerified: true, active: true },
      { _id: 'u-new', email: 'new@example.com', isVerified: false, active: true },
    );
    const unknown = await handlers.resendVerificationEmail(
      call({ email: 'missing@example.com' }),
    );
    const verified = await handlers.resendVerificationEmail(
      call({ email: 'ok@example.com' }),
    );
    assert.equal(unknown, verified);
    assert.equal(table('Token').length, 0);
    assert.equal(emails.length, 0);
  });

  it('answers a resend the same while another send for the address is running', async () => {
    table('User').push({
      _id: 'u-new',
      email: 'new@example.com',
      isVerified: false,
      active: true,
    });
    const config = ConfigController.getInstance().config;
    config.local.verification.method = 'code';
    const busySdk = {
      ...grpcSdk,
      state: { tryAcquireLock: async () => null },
    } as unknown as ConduitGrpcSdk;
    const busyHandlers = new LocalHandlers(busySdk);

    const unknown = await handlers.resendVerificationEmail(
      call({ email: 'missing@example.com' }),
    );
    const busy = await busyHandlers.resendVerificationEmail(
      call({ email: 'new@example.com' }),
    );
    assert.equal(busy, unknown);
    assert.equal(table('Token').length, 0);
    assert.equal(emails.length, 0);
  });

  it('keeps the token of a send that is still running when a second resend is refused', async () => {
    table('User').push({
      _id: 'u-new',
      email: 'new@example.com',
      isVerified: false,
      active: true,
    });
    const config = ConfigController.getInstance().config;
    config.local.verification.method = 'code';
    // the second click read the old token before the first click replaced it
    table('Token').push(
      {
        _id: 'old',
        user: 'u-new',
        tokenType: TokenType.VERIFICATION_TOKEN,
        token: 'old-token',
        createdAt: new Date(Date.now() - 120_000),
      },
      {
        _id: 'first-click',
        user: 'u-new',
        tokenType: TokenType.VERIFICATION_TOKEN,
        token: 'first-click-token',
        createdAt: new Date(),
      },
    );
    const busySdk = {
      ...grpcSdk,
      state: { tryAcquireLock: async () => null },
    } as unknown as ConduitGrpcSdk;
    const busyHandlers = new LocalHandlers(busySdk);

    assert.equal(
      await busyHandlers.resendVerificationEmail(call({ email: 'new@example.com' })),
      'Verification code sent',
    );
    assert.deepEqual(
      table('Token').map(t => t._id),
      ['first-click'],
    );
  });

  it('resends right away after a failed send', async () => {
    table('User').push({
      _id: 'u-new',
      email: 'new@example.com',
      isVerified: false,
      active: true,
    });
    const config = ConfigController.getInstance().config;
    config.local.verification.method = 'link';
    let smtpDown = true;
    const flakySdk = {
      ...grpcSdk,
      config: { get: async () => ({ hostUrl: 'https://api.example.com' }) },
      emailProvider: {
        sendEmail: async (template: string, params: Doc) => {
          if (smtpDown) throw new Error('smtp down');
          emails.push({ template, params });
        },
      },
    } as unknown as ConduitGrpcSdk;
    const flakyHandlers = new LocalHandlers(flakySdk);
    // set by module init, which the test does not run
    Object.assign(flakyHandlers, { emailModule: flakySdk.emailProvider });

    await assert.rejects(
      () => flakyHandlers.resendVerificationEmail(call({ email: 'new@example.com' })),
      (err: unknown) =>
        getConduitCode(err as Error) === errors.AUTH_EMAIL_DELIVERY_FAILED.conduitCode,
    );
    assert.equal(table('Token').length, 0);

    smtpDown = false;
    await flakyHandlers.resendVerificationEmail(call({ email: 'new@example.com' }));
    assert.equal(emails.length, 1);
    assert.equal(table('Token').length, 1);
  });

  it('classifies account state errors only', () => {
    assert.equal(
      isAccountStateError(new ModuleError(errors.ANONYMOUS_USER_NOT_ELIGIBLE)),
      true,
    );
    assert.equal(
      isAccountStateError(new ModuleError(errors.VERIFICATION_RESEND_THROTTLED)),
      true,
    );
    assert.equal(
      isAccountStateError(new ModuleError(errors.AUTH_EMAIL_DELIVERY_FAILED)),
      false,
    );
    assert.equal(isAccountStateError(new Error('boom')), false);
  });
});

describe('one time codes', () => {
  it('are six digits', () => {
    for (let i = 0; i < 200; i++) {
      assert.match(AuthUtils.generateOtp(), /^\d{6}$/);
    }
  });
});

describe('token lifetime', () => {
  it('sets an expiry on new tokens unless one is given', async () => {
    const created = await Token.getInstance().create({
      tokenType: TokenType.PASSWORD_RESET_TOKEN,
      user: 'u1',
      token: 'a',
    });
    assert.ok(created.expiresAt instanceof Date);
    assert.ok(created.expiresAt.getTime() > Date.now());
    const opted = await Token.getInstance().create({
      tokenType: TokenType.PASSWORD_RESET_TOKEN,
      user: 'u1',
      token: 'b',
      expiresAt: null as unknown as Date,
    });
    assert.equal(opted.expiresAt, null);
    const magic = await Token.getInstance().create({
      tokenType: TokenType.MAGIC_LINK,
      user: 'u1',
      token: 'c',
    });
    assert.equal(magic.expiresAt, undefined);
  });

  it('does not return expired or legacy over-age tokens', async () => {
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    table('Token').push(
      {
        _id: 'e1',
        tokenType: TokenType.VERIFICATION_TOKEN,
        token: 'legacy',
        createdAt: old,
      },
      {
        _id: 'e2',
        tokenType: TokenType.VERIFICATION_TOKEN,
        token: 'expired',
        createdAt: new Date(),
        expiresAt: new Date(Date.now() - 1000),
      },
      {
        _id: 'e3',
        tokenType: TokenType.VERIFICATION_TOKEN,
        token: 'fresh',
        createdAt: new Date(),
      },
    );
    assert.equal(await Token.getInstance().findOne({ token: 'legacy' }), null);
    assert.equal(await Token.getInstance().findOne({ token: 'expired' }), null);
    assert.equal((await Token.getInstance().findOne({ token: 'fresh' }))?._id, 'e3');
    const all = await Token.getInstance().findMany({
      tokenType: TokenType.VERIFICATION_TOKEN,
    });
    assert.deepEqual(
      all.map(t => t._id),
      ['e3'],
    );
  });
});

describe('verifyCode', () => {
  const sms = (verified: boolean) =>
    ({ sms: { verify: async () => ({ verified }) } }) as unknown as ConduitGrpcSdk;

  it('consumes the token and the other codes sent to the number', async () => {
    table('Token').push(
      {
        _id: 'p1',
        tokenType: TokenType.LOGIN_WITH_PHONE_NUMBER_TOKEN,
        token: 'one',
        data: { phone: '+3069', verification: 'sid1' },
      },
      {
        _id: 'p2',
        tokenType: TokenType.LOGIN_WITH_PHONE_NUMBER_TOKEN,
        token: 'two',
        data: { phone: '+3069', verification: 'sid2' },
      },
      {
        _id: 'p3',
        tokenType: TokenType.LOGIN_WITH_PHONE_NUMBER_TOKEN,
        token: 'three',
        data: { phone: '+3070', verification: 'sid3' },
      },
    );
    const token = table('Token')[0] as unknown as Token;
    assert.equal(await AuthUtils.verifyCode(sms(true), token, '123456'), true);
    assert.deepEqual(
      table('Token').map(t => t._id),
      ['p3'],
    );
    // the same token cannot be verified a second time
    assert.equal(await AuthUtils.verifyCode(sms(true), token, '123456'), false);
  });

  it('keeps the token when the code is wrong', async () => {
    table('Token').push({
      _id: 'p1',
      tokenType: TokenType.LOGIN_WITH_PHONE_NUMBER_TOKEN,
      token: 'one',
      data: { phone: '+3069', verification: 'sid1' },
    });
    const token = table('Token')[0] as unknown as Token;
    assert.equal(await AuthUtils.verifyCode(sms(false), token, '000000'), false);
    assert.equal(table('Token').length, 1);
  });
});

describe('authenticateChecks', () => {
  const config = { local: { verification: { required: true } } } as never;
  const codeOfError = (error: unknown) =>
    error instanceof GrpcError
      ? (JSON.parse(error.message) as { conduitCode?: string }).conduitCode
      : undefined;

  async function outcome(user: Doc, password: string) {
    try {
      await authenticateChecks(password, config, user as never);
      return 'ok';
    } catch (error) {
      return codeOfError(error) ?? String(error);
    }
  }

  it('reveals nothing about the account before the password matched', async () => {
    const hashedPassword = await AuthUtils.hashPassword('right-password', 4);
    const blocked = { active: false, isVerified: false, hashedPassword };
    assert.equal(await outcome(blocked, 'wrong'), 'INVALID_CREDENTIALS');
    assert.equal(
      await outcome({ active: true, isVerified: false, hashedPassword }, 'wrong'),
      'INVALID_CREDENTIALS',
    );
    assert.equal(
      await outcome({ active: false, isVerified: true }, 'x'),
      'INVALID_CREDENTIALS',
    );
    assert.equal(
      await outcome({ active: true, isVerified: true }, 'x'),
      'INVALID_CREDENTIALS',
    );
  });

  it('reveals the account state only after a matching password', async () => {
    const hashedPassword = await AuthUtils.hashPassword('right-password', 4);
    assert.equal(
      await outcome(
        { active: false, isVerified: true, hashedPassword },
        'right-password',
      ),
      'USER_BLOCKED',
    );
    assert.equal(
      await outcome(
        { active: true, isVerified: false, hashedPassword },
        'right-password',
      ),
      'ACCOUNT_NOT_VERIFIED',
    );
    assert.equal(
      await outcome({ active: true, isVerified: true, hashedPassword }, 'right-password'),
      'ok',
    );
  });
});

describe('email verification', () => {
  const pendingTokens = () => [
    {
      _id: 't-old',
      user: 'u-new',
      tokenType: TokenType.VERIFICATION_TOKEN,
      token: 'old',
    },
    {
      _id: 't-new',
      user: 'u-new',
      tokenType: TokenType.VERIFICATION_TOKEN,
      token: 'new',
    },
    {
      _id: 't-other',
      user: 'u-other',
      tokenType: TokenType.VERIFICATION_TOKEN,
      token: 'x',
    },
    {
      _id: 't-reset',
      user: 'u-new',
      tokenType: TokenType.PASSWORD_RESET_TOKEN,
      token: 'r',
    },
  ];
  const verifySdk = {
    ...grpcSdk,
    database,
    state: {
      setKey: async () => undefined,
      consumeKeyIfMatchesResult: async () => 'ok' as const,
    },
  } as unknown as ConduitGrpcSdk;
  const verifyHandlers = new LocalHandlers(verifySdk);

  beforeEach(() => {
    table('User').push(
      { _id: 'u-new', email: 'new@example.com', isVerified: false, active: true },
      { _id: 'u-other', email: 'other@example.com', isVerified: false, active: true },
    );
    table('Token').push(...pendingTokens());
  });

  it('removes every verification token of the user when a link is used', async () => {
    await verifyHandlers.verifyEmail(call({ verificationToken: 'old' }));

    assert.equal(table('User').find(u => u._id === 'u-new')!.isVerified, true);
    assert.deepEqual(
      table('Token').map(t => t._id),
      ['t-other', 't-reset'],
    );
  });

  it('removes every verification token of the user when a code is used', async () => {
    await verifyHandlers.verifyEmailWithCode(
      call({ email: 'new@example.com', code: '123456' }),
    );

    assert.equal(table('User').find(u => u._id === 'u-new')!.isVerified, true);
    assert.deepEqual(
      table('Token').map(t => t._id),
      ['t-other', 't-reset'],
    );
  });
});

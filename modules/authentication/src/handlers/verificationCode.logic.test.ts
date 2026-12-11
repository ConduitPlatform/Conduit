import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getConduitCode, GrpcError } from '@conduitplatform/grpc-sdk';
import { errors } from '../errors.js';
import { status } from '@grpc/grpc-js';
import {
  consumeEmailVerificationCode,
  EMAIL_CODE_MAX_ATTEMPTS,
  EMAIL_CODE_TTL_MS,
  emailCodeKeys,
  sendEmailVerificationCode,
} from './verificationCode.logic.js';

describe('emailCodeKeys', () => {
  it('puts the code and attempt keys under one hash tag', () => {
    const { codeKey, attemptsKey } = emailCodeKeys('user@example.com');
    assert.match(codeKey, /^\{[0-9a-f]{64}\}$/);
    assert.equal(attemptsKey, `${codeKey}:attempts`);
    assert.notEqual(emailCodeKeys('other@example.com').codeKey, codeKey);
  });
});

describe('consumeEmailVerificationCode', () => {
  it('passes the keys, code and attempt limit to the state store', async () => {
    const calls: unknown[][] = [];
    await consumeEmailVerificationCode(
      async (...args) => {
        calls.push(args);
        return true;
      },
      async () => '123456',
      'user@example.com',
      '123456',
    );
    const { codeKey, attemptsKey } = emailCodeKeys('user@example.com');
    assert.deepEqual(calls, [[codeKey, attemptsKey, '123456', EMAIL_CODE_MAX_ATTEMPTS]]);
    assert.equal(EMAIL_CODE_MAX_ATTEMPTS, 5);
  });

  it('rejects a code the state store does not consume', async () => {
    await assert.rejects(
      () =>
        consumeEmailVerificationCode(
          async () => false,
          async () => '123456',
          'user@example.com',
          '000000',
        ),
      (err: unknown) =>
        err instanceof GrpcError &&
        err.code === status.INVALID_ARGUMENT &&
        getConduitCode(err) === errors.VERIFICATION_CODE_INVALID.conduitCode,
    );
  });
});

describe('consumeEmailVerificationCode expiry', () => {
  it('reports a missing code as expired without consuming anything', async () => {
    let consumed = false;
    await assert.rejects(
      () =>
        consumeEmailVerificationCode(
          async () => {
            consumed = true;
            return false;
          },
          async () => null,
          'user@example.com',
          '1234',
        ),
      (err: unknown) =>
        err instanceof GrpcError &&
        err.code === status.FAILED_PRECONDITION &&
        getConduitCode(err) === errors.VERIFICATION_CODE_EXPIRED.conduitCode,
    );
    assert.equal(consumed, false);
  });
});

describe('sendEmailVerificationCode', () => {
  const user = { _id: 'u1', email: 'user@example.com', hashedPassword: 'secret' };

  it('emails the code without the password hash, then stores it', async () => {
    const calls: unknown[][] = [];
    await sendEmailVerificationCode(user, {
      generateOtp: () => '4321',
      sendEmail: async (...args) => void calls.push(['send', ...args]),
      clearKey: async key => void calls.push(['clear', key]),
      setKey: async (...args) => void calls.push(['set', ...args]),
    });
    const { codeKey, attemptsKey } = emailCodeKeys(user.email);
    assert.deepEqual(calls, [
      [
        'send',
        'EmailVerificationWithCode',
        {
          email: user.email,
          variables: { code: '4321', user: { _id: 'u1', email: user.email } },
        },
      ],
      ['clear', attemptsKey],
      ['set', codeKey, '4321', EMAIL_CODE_TTL_MS],
    ]);
  });

  it('stores nothing when the email fails to send', async () => {
    const stored: string[] = [];
    await assert.rejects(() =>
      sendEmailVerificationCode(user, {
        sendEmail: async () => {
          throw new Error('mail down');
        },
        clearKey: async key => void stored.push(key),
        setKey: async key => void stored.push(key),
      }),
    );
    assert.deepEqual(stored, []);
  });
});

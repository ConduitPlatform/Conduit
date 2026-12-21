import { createHash } from 'crypto';
import type { ConsumeKeyResult } from '@conduitplatform/grpc-sdk';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';

export const EMAIL_CODE_TTL_MS = 2 * 60 * 1000;
export const EMAIL_CODE_MAX_ATTEMPTS = 5;

export type ConsumeKeyIfMatchesResult = (
  keyName: string,
  attemptsKey: string,
  value: string,
  maxAttempts: number,
) => Promise<ConsumeKeyResult>;

/** The hash tag keeps both keys in one Redis Cluster slot. */
export function emailCodeKeys(email: string) {
  const tag = `{${createHash('sha256').update(email).digest('hex')}}`;
  return { codeKey: tag, attemptsKey: `${tag}:attempts` };
}

/**
 * Consumes the emailed code. A wrong code counts as an attempt; a missing one (expired,
 * already used, or out of attempts) asks for a new code.
 */
export async function consumeEmailVerificationCode(
  consumeKeyIfMatchesResult: ConsumeKeyIfMatchesResult,
  email: string,
  code: string,
): Promise<void> {
  const { codeKey, attemptsKey } = emailCodeKeys(email);
  const result = await consumeKeyIfMatchesResult(
    codeKey,
    attemptsKey,
    code,
    EMAIL_CODE_MAX_ATTEMPTS,
  );
  if (result === 'ok') return;
  if (result === 'missing') throw new ModuleError(errors.VERIFICATION_CODE_EXPIRED);
  throw new ModuleError(errors.VERIFICATION_CODE_INVALID);
}

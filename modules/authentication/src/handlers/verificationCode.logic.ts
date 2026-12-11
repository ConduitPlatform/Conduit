import { createHash } from 'crypto';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import { AuthUtils } from '../utils/index.js';

export const EMAIL_CODE_TTL_MS = 2 * 60 * 1000;
export const EMAIL_CODE_MAX_ATTEMPTS = 5;

export type ConsumeKeyIfMatches = (
  keyName: string,
  attemptsKey: string,
  value: string,
  maxAttempts: number,
) => Promise<boolean>;

/** The hash tag keeps both keys in one Redis Cluster slot. */
export function emailCodeKeys(email: string) {
  const tag = `{${createHash('sha256').update(email).digest('hex')}}`;
  return { codeKey: tag, attemptsKey: `${tag}:attempts` };
}

export type GetKey = (keyName: string) => Promise<string | null>;

export async function consumeEmailVerificationCode(
  consumeKeyIfMatches: ConsumeKeyIfMatches,
  getKey: GetKey,
  email: string,
  code: string,
): Promise<void> {
  const { codeKey, attemptsKey } = emailCodeKeys(email);
  // a missing key means the code expired or ran out of attempts
  if ((await getKey(codeKey)) === null) {
    throw new ModuleError(errors.VERIFICATION_CODE_EXPIRED);
  }
  if (!(await consumeKeyIfMatches(codeKey, attemptsKey, code, EMAIL_CODE_MAX_ATTEMPTS))) {
    throw new ModuleError(errors.VERIFICATION_CODE_INVALID);
  }
}

export type VerificationCodeUser = { email: string; hashedPassword?: string };

export interface VerificationCodeDeps {
  sendEmail: (
    template: string,
    params: { email: string; variables: Record<string, unknown> },
  ) => Promise<unknown>;
  clearKey: (keyName: string) => Promise<unknown>;
  setKey: (keyName: string, value: string, expiryMs: number) => Promise<unknown>;
  generateOtp?: () => string;
}

/** Emails a fresh code, then stores it (send first, so a failed send leaves no code). */
export async function sendEmailVerificationCode(
  user: VerificationCodeUser,
  deps: VerificationCodeDeps,
): Promise<void> {
  const safeUser: Partial<VerificationCodeUser> = { ...user };
  delete safeUser.hashedPassword;
  const otp = (deps.generateOtp ?? AuthUtils.generateOtp)();
  const { codeKey, attemptsKey } = emailCodeKeys(user.email);
  await deps.sendEmail('EmailVerificationWithCode', {
    email: user.email,
    variables: { code: otp, user: safeUser },
  });
  await deps.clearKey(attemptsKey);
  await deps.setKey(codeKey, otp, EMAIL_CODE_TTL_MS);
}

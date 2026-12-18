import { ConduitGrpcSdk, Email, parseErrorPayload } from '@conduitplatform/grpc-sdk';
import { ConfigController, ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import { v4 as uuid } from 'uuid';
import { TokenType } from '../constants/index.js';
import { Token, User } from '../models/index.js';
import { AuthUtils } from '../utils/index.js';
import { EMAIL_CODE_TTL_MS, emailCodeKeys } from './verificationCode.logic.js';

const CODE_SEND_LOCK_TTL_MS = 30_000;
// Shorter than the lock: the lock is not extended, so it must outlive the send. A send
// that times out may still arrive later, carrying a code that is no longer valid.
export const CODE_SEND_TIMEOUT_MS = 20_000;

function deliveryFailed(e: unknown): ModuleError {
  return new ModuleError(errors.AUTH_EMAIL_DELIVERY_FAILED, parseErrorPayload(e).message);
}

function withSendTimeout<T>(send: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`email send timed out after ${ms}ms`)), ms);
  });
  return Promise.race([send, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Creates the verification token and emails the user a link or a code, following
 * `local.verification.method`. A failed send removes the token it created, so the user
 * can ask for another email right away, and throws AUTH_EMAIL_DELIVERY_FAILED.
 *
 * Code mode needs the state store (VERIFICATION_UNAVAILABLE otherwise). A new code
 * replaces any earlier one and starts with full attempts; a failed send leaves no valid
 * code. While a code send for the address is running, another throws
 * VERIFICATION_RESEND_THROTTLED without creating anything.
 *
 * Shared by the REST register/resend routes and gRPC `userCreate`.
 */
export async function sendEmailVerification(
  grpcSdk: ConduitGrpcSdk,
  emailModule: Email,
  user: User,
  redirectUri?: string,
  sendTimeoutMs = CODE_SEND_TIMEOUT_MS,
) {
  const config = ConfigController.getInstance().config;
  const state = grpcSdk.state;
  // check before the token exists, so a misconfigured server changes nothing
  if (config.local.verification.method === 'code' && !state) {
    throw new ModuleError(errors.VERIFICATION_UNAVAILABLE);
  }
  const customRedirectUri = AuthUtils.validateRedirectUri(redirectUri);
  const createToken = () =>
    Token.getInstance().create({
      tokenType: TokenType.VERIFICATION_TOKEN,
      user: user._id,
      token: uuid(),
      data: { customRedirectUri },
    });
  const discardToken = (token: Token) =>
    Token.getInstance()
      .deleteOne({ _id: token._id })
      .catch(e => {
        ConduitGrpcSdk.Logger.error(
          `Verification token not removed: ${parseErrorPayload(e).message}`,
        );
      });

  const safeUser = { ...user };
  delete safeUser.hashedPassword;
  if (config.local.verification.method === 'link') {
    const serverConfig = await grpcSdk.config.get('router');
    const verificationToken = await createToken();
    const link = `${serverConfig.hostUrl}/hook/authentication/verify-email/${verificationToken.token}`;
    try {
      await emailModule.sendEmail('EmailVerification', {
        email: user.email,
        variables: {
          link,
          user: safeUser,
        },
      });
    } catch (e) {
      await discardToken(verificationToken);
      throw deliveryFailed(e);
    }
    return;
  }

  const { codeKey, attemptsKey } = emailCodeKeys(user.email);
  // One send per address at a time, so the stored code is always the one in the latest
  // email; an overlapping send is refused at once rather than queued.
  const lock = await state!.tryAcquireLock(`${codeKey}:send`, CODE_SEND_LOCK_TTL_MS);
  if (!lock) {
    throw new ModuleError(errors.VERIFICATION_RESEND_THROTTLED);
  }
  try {
    const verificationToken = await createToken();
    // stored before sending (a fast submit must find it); this replaces any earlier code
    const otp = AuthUtils.generateOtp();
    await state!.clearKey(attemptsKey);
    await state!.setKey(codeKey, otp, EMAIL_CODE_TTL_MS);
    try {
      await withSendTimeout(
        emailModule.sendEmail('EmailVerificationWithCode', {
          email: user.email,
          variables: {
            code: otp,
            user: safeUser,
          },
        }),
        sendTimeoutMs,
      );
    } catch (e) {
      await state!.clearKey(codeKey);
      await discardToken(verificationToken);
      throw deliveryFailed(e);
    }
  } finally {
    await state!.releaseLock(lock).catch(e => {
      ConduitGrpcSdk.Logger.error(
        `Code send lock not released: ${parseErrorPayload(e).message}`,
      );
    });
  }
}

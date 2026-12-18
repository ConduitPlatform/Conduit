import {
  ConduitGrpcSdk,
  Email,
  isLockContention,
  parseErrorPayload,
} from '@conduitplatform/grpc-sdk';
import { ConfigController, ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import { v4 as uuid } from 'uuid';
import { TokenType } from '../constants/index.js';
import { Token, User } from '../models/index.js';
import { AuthUtils } from '../utils/index.js';
import { EMAIL_CODE_TTL_MS, emailCodeKeys } from './verificationCode.logic.js';

const CODE_SEND_LOCK_TTL_MS = 30_000;

/**
 * Creates the verification token and emails the user a link or a code, following
 * `local.verification.method`. A new code replaces any earlier one and starts with full
 * attempts; a failed send leaves no valid code. A failed send throws
 * AUTH_EMAIL_DELIVERY_FAILED, and code mode without a state store throws
 * VERIFICATION_UNAVAILABLE. Shared by the REST register/resend routes and gRPC `userCreate`.
 */
export async function sendEmailVerification(
  grpcSdk: ConduitGrpcSdk,
  emailModule: Email,
  user: User,
  redirectUri?: string,
) {
  const config = ConfigController.getInstance().config;
  const state = grpcSdk.state;
  // check before the token exists, so a misconfigured server changes nothing
  if (config.local.verification.method === 'code' && !state) {
    throw new ModuleError(errors.VERIFICATION_UNAVAILABLE);
  }
  const verificationToken: Token = await Token.getInstance().create({
    tokenType: TokenType.VERIFICATION_TOKEN,
    user: user._id,
    token: uuid(),
    data: {
      customRedirectUri: AuthUtils.validateRedirectUri(redirectUri),
    },
  });

  const safeUser = { ...user };
  delete safeUser.hashedPassword;
  if (config.local.verification.method === 'link') {
    const serverConfig = await grpcSdk.config.get('router');
    const link = `${serverConfig.hostUrl}/hook/authentication/verify-email/${verificationToken.token}`;
    await emailModule
      .sendEmail('EmailVerification', {
        email: user.email,
        variables: {
          link,
          user: safeUser,
        },
      })
      .catch(e => {
        throw new ModuleError(
          errors.AUTH_EMAIL_DELIVERY_FAILED,
          parseErrorPayload(e).message,
        );
      });
    return;
  }

  const { codeKey, attemptsKey } = emailCodeKeys(user.email);
  // One send per address at a time, so the stored code is always the one in the latest
  // email. The code is stored before sending (a fast submit must find it) and removed if
  // the send fails; storing it also replaces any earlier code.
  try {
    await state!.usingLock(`${codeKey}:send`, CODE_SEND_LOCK_TTL_MS, async () => {
      const otp = AuthUtils.generateOtp();
      await state!.clearKey(attemptsKey);
      await state!.setKey(codeKey, otp, EMAIL_CODE_TTL_MS);
      try {
        await emailModule.sendEmail('EmailVerificationWithCode', {
          email: user.email,
          variables: {
            code: otp,
            user: safeUser,
          },
        });
      } catch (e) {
        await state!.clearKey(codeKey);
        throw new ModuleError(
          errors.AUTH_EMAIL_DELIVERY_FAILED,
          parseErrorPayload(e).message,
        );
      }
    });
  } catch (e) {
    if (await isLockContention(e)) {
      throw new ModuleError(errors.VERIFICATION_RESEND_THROTTLED);
    }
    throw e;
  }
}

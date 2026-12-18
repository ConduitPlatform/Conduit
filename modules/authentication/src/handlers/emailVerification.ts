import { ConduitGrpcSdk, Email } from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import { v4 as uuid } from 'uuid';
import { TokenType } from '../constants/index.js';
import { Token, User } from '../models/index.js';
import { AuthUtils } from '../utils/index.js';
import { EMAIL_CODE_TTL_MS, emailCodeKeys } from './verificationCode.logic.js';

/**
 * Creates the verification token and emails the user a link or a code, following
 * `local.verification.method`. A new code replaces any earlier one: the old code and its
 * attempt count are cleared before sending, so a failed send leaves no valid code behind.
 * Shared by the REST register/resend routes and gRPC `userCreate`.
 */
export async function sendEmailVerification(
  grpcSdk: ConduitGrpcSdk,
  emailModule: Email,
  user: User,
  redirectUri?: string,
) {
  const config = ConfigController.getInstance().config;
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
    await emailModule.sendEmail('EmailVerification', {
      email: user.email,
      variables: {
        link,
        user: safeUser,
      },
    });
    return;
  }

  const { codeKey, attemptsKey } = emailCodeKeys(user.email);
  await grpcSdk.state!.clearKey(codeKey);
  await grpcSdk.state!.clearKey(attemptsKey);
  const otp = AuthUtils.generateOtp();
  await emailModule.sendEmail('EmailVerificationWithCode', {
    email: user.email,
    variables: {
      code: otp,
      user: safeUser,
    },
  });
  await grpcSdk.state!.setKey(codeKey, otp, EMAIL_CODE_TTL_MS);
}

import jwt from 'jsonwebtoken';
import { compare, hash } from 'bcrypt';
import { type FindOneOptions } from '@conduitplatform/grpc-sdk';
import { ConfigController, ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';
import { Admin, AdminTwoFactorSecret } from '../../models/index.js';
import { isNil } from 'lodash-es';
import * as twoFactor from '@conduitplatform/node-2fa';
import {
  consumeTotp,
  loginFailureKey,
  registerAttempt,
  type ThrottleStore,
} from './loginThrottle.js';

export function adminTokenClaims(admin: { _id: unknown; tokenVersion?: number }) {
  return { id: String(admin._id), tv: admin.tokenVersion ?? 0 };
}

export function hasCurrentTokenVersion(
  decoded: { tv?: unknown },
  admin: { tokenVersion?: number },
) {
  return (typeof decoded.tv === 'number' ? decoded.tv : 0) === (admin.tokenVersion ?? 0);
}

export function signToken(data: any, secret: string, expiresIn?: number) {
  return jwt.sign(data, secret, {
    expiresIn: expiresIn ?? '6 hours',
    algorithm: 'HS256',
  });
}

export function verifyToken(token: string, secret: string): any {
  return jwt.verify(token, secret, { algorithms: ['HS256'] });
}

export function verifyTwoFactorToken(
  secret: string,
  token?: string,
  window?: number,
): ReturnType<typeof twoFactor.verifyToken> {
  return twoFactor.verifyToken(secret, token, window);
}

export async function hashPassword(password: string, rounds?: number) {
  return hash(password, rounds ?? 11);
}

export function comparePasswords(password: string, hashed: string) {
  return compare(password, hashed);
}

export function generateToken(secret: string) {
  return twoFactor.generateToken(secret);
}

export async function verifyAdminTotp(
  store: ThrottleStore,
  admin: Admin,
  code?: string,
  clientIp?: string,
) {
  const secret = await AdminTwoFactorSecret.getInstance().findOne(
    { adminId: admin._id },
    { readPreference: 'primary' } satisfies FindOneOptions,
  );
  if (isNil(secret)) throw new ModuleError(errors.ADMIN_TWO_FA_NOT_CONFIGURED);
  await verifyTotpForSecret(store, admin._id, secret.secret, code, clientIp);
}

export async function verifyTotpForSecret(
  store: ThrottleStore,
  adminId: string,
  secret: string,
  code?: string,
  clientIp?: string,
) {
  const verification = verifyTwoFactorToken(secret, code, 1);
  await consumeTotp(store, adminId, verification, Date.now(), clientIp);
}

export async function verify2Fa(
  store: ThrottleStore,
  admin: Admin,
  code: string,
  clientIp?: string,
) {
  await verifyAdminTotp(store, admin, code, clientIp);
  const authConfig = ConfigController.getInstance().config.auth;
  const { tokenSecret, tokenExpirationTime } = authConfig;
  return signToken(adminTokenClaims(admin), tokenSecret, tokenExpirationTime);
}

/** Re-checks the admin password (and TOTP code with 2FA on) before a sensitive change. */
export async function requireReauthentication(
  store: ThrottleStore,
  context: { admin: Admin; adminAuthMethod?: string },
  params: { password?: string; code?: string },
  clientIp?: string,
) {
  if (context.adminAuthMethod === 'apiToken') {
    throw new ModuleError(errors.ADMIN_REAUTH_NOT_ALLOWED_FOR_API_TOKEN);
  }
  const { admin } = context;
  const { password, code } = params;
  if (!password) throw new ModuleError(errors.ADMIN_REAUTH_FAILED);
  const failKey = loginFailureKey(admin.username, clientIp);
  await registerAttempt(store, failKey);
  const stored = await Admin.getInstance().findOne(
    { _id: admin._id },
    { select: '+password' },
  );
  if (isNil(stored) || !(await comparePasswords(password, stored.password))) {
    throw new ModuleError(errors.ADMIN_REAUTH_FAILED);
  }
  await store.del(failKey);
  if (admin.hasTwoFA) {
    if (!code) throw new ModuleError(errors.ADMIN_REAUTH_FAILED);
    try {
      await verifyAdminTotp(store, admin, code, clientIp);
    } catch (e) {
      // report code problems as a failed re-check
      const conduitCode = (e as { conduitCode?: string })?.conduitCode;
      if (
        conduitCode === errors.ADMIN_TWO_FA_CODE_INVALID.conduitCode ||
        conduitCode === errors.ADMIN_TWO_FA_NOT_CONFIGURED.conduitCode
      ) {
        throw new ModuleError(errors.ADMIN_REAUTH_FAILED);
      }
      throw e;
    }
  }
}

export async function generateSecret(options?: { name: string; account: string }) {
  return twoFactor.generateSecret(options);
}

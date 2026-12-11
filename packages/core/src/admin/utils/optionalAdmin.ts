import { isNil } from 'lodash-es';
import type { FindManyOptions } from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import { Admin, AdminApiToken } from '../../models/index.js';
import { comparePasswords, hasCurrentTokenVersion, verifyToken } from './auth.js';
import { isRealtimeTicket } from '../realtime/ticket.js';

/** Resolves the admin behind an Authorization header on unauthenticated routes. */
export async function findAdminByAuthorization(header: unknown) {
  if (typeof header !== 'string') return null;
  const parts = header.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer' || !parts[1]) return null;
  const token = parts[1];
  try {
    if (token.startsWith('cdt_')) return await adminForApiToken(token);
    return await adminForJwt(token);
  } catch {
    return null;
  }
}

async function adminForJwt(token: string) {
  const { tokenSecret } = ConfigController.getInstance().config.auth;
  const decoded = verifyToken(token, tokenSecret);
  if (decoded.twoFaRequired || isRealtimeTicket(decoded)) return null;
  const admin = await Admin.getInstance().findOne({ _id: decoded.id });
  if (isNil(admin)) return null;
  return hasCurrentTokenVersion(decoded, admin) ? admin : null;
}

async function adminForApiToken(token: string) {
  const candidates = await AdminApiToken.getInstance().findMany(
    { tokenPrefix: token.substring(0, 12) },
    { select: '+hashedToken', readPreference: 'primary' } satisfies FindManyOptions,
  );
  for (const candidate of candidates) {
    if (!(await comparePasswords(token, candidate.hashedToken))) continue;
    if (candidate.expiresAt && new Date(candidate.expiresAt) < new Date()) return null;
    return Admin.getInstance().findOne({ _id: candidate.adminId });
  }
  return null;
}

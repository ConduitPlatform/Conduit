import type { NextFunction, Response } from 'express';
import type { ConduitRequest } from '@conduitplatform/hermes';
import type { Admin } from '../../models/index.js';
import { errors } from '../../errors.js';
import { sendError } from './errorResponse.js';
import { isAllowedDuringPasswordChange } from './passwordChange.js';

/**
 * Lets an authenticated admin through, unless they must change their password and the
 * request is not one that helps them do so. Returns whether the admin was let through.
 */
export function admitAdmin(
  admin: Admin,
  req: ConduitRequest,
  res: Response,
  next: NextFunction,
  authMethod: 'jwt' | 'apiToken',
): boolean {
  if (admin.passwordChangeRequired === true && !isAllowedDuringPasswordChange(req)) {
    sendError(res, errors.ADMIN_PASSWORD_CHANGE_REQUIRED);
    return false;
  }
  req.conduit!.admin = admin;
  req.conduit!.adminAuthMethod = authMethod;
  next();
  return true;
}

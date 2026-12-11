import type { NextFunction, Response } from 'express';
import { isDev } from '../utils/middleware.js';
import { type ConduitRequest, isSocketHandshake } from '@conduitplatform/hermes';
import { errors } from '../../errors.js';
import { sendError } from '../utils/errorResponse.js';
import { isValidMasterKey } from '../utils/masterKey.js';

export function getAdminMiddleware(configManager: any) {
  return async function adminMiddleware(
    req: ConduitRequest,
    res: Response,
    next: NextFunction,
  ) {
    // Excluded routes
    // GraphQL explorer page only: a query string would execute an operation
    const graphQlCheck = req.method === 'GET' && req.originalUrl === '/graphql';
    if (
      (req.originalUrl.indexOf('/swagger') === 0 ||
        req.originalUrl.indexOf('/reference') === 0 ||
        graphQlCheck) &&
      (await isDev(configManager))
    ) {
      return next();
    }
    if (
      req.originalUrl.indexOf('/ready') === 0 ||
      req.originalUrl.indexOf('/live') === 0
    ) {
      return next();
    }
    // Allow API tokens (cdt_*) and Socket.IO handshakes with a Bearer token to
    // skip masterkey. Auth.middleware still validates the credential.
    const authHeader = req.headers.authorization;
    if (
      typeof authHeader === 'string' &&
      authHeader.startsWith('Bearer ') &&
      (authHeader.startsWith('Bearer cdt_') || isSocketHandshake(req))
    ) {
      return next();
    }
    if (!isValidMasterKey(req.headers.masterkey, process.env.MASTER_KEY))
      return sendError(res, errors.ADMIN_MASTER_KEY_INVALID);
    next();
  };
}

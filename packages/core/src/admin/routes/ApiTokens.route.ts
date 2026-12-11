import crypto from 'crypto';
import { AdminApiToken } from '../../models/index.js';
import { hashPassword, requireReauthentication } from '../utils/auth.js';
import { getThrottleStore } from '../utils/loginThrottle.js';
import { resolveApiTokenExpiry } from '../utils/apiTokenExpiry.js';
import { ConduitRoute } from '@conduitplatform/hermes';
import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteParameters,
  ConduitRouteReturnDefinition,
} from '@conduitplatform/grpc-sdk';
import {
  ConduitString,
  ConduitNumber,
  ConduitDate,
  ModuleError,
} from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';

/**
 * Generates a cryptographically secure random token.
 * @param bytes Number of random bytes (default 32)
 * @returns Base64url encoded random string
 */
function generateRandomToken(bytes: number = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

/**
 * POST /api-tokens
 * Creates a new API token for the authenticated admin.
 * The plaintext token is only returned once during creation.
 */
export function createApiTokenRoute(grpcSdk: ConduitGrpcSdk) {
  return new ConduitRoute(
    {
      path: '/api-tokens',
      action: ConduitRouteActions.POST,
      description:
        'Create a new API token for the authenticated admin. The token is only shown once and cannot be retrieved later.',
      bodyParams: {
        name: ConduitString.Required,
        expiresInDays: ConduitNumber.Optional,
        password: ConduitString.Optional,
        code: ConduitString.Optional,
      },
      errors: [
        errors.ADMIN_REAUTH_FAILED,
        errors.ADMIN_REAUTH_NOT_ALLOWED_FOR_API_TOKEN,
        errors.API_TOKEN_EXPIRY_TOO_LONG,
        errors.ADMIN_LOGIN_THROTTLED,
      ],
    },
    new ConduitRouteReturnDefinition('CreateApiToken', {
      id: ConduitString.Required,
      name: ConduitString.Required,
      token: ConduitString.Required,
      expiresAt: ConduitDate.Optional,
      createdAt: ConduitDate.Required,
    }),
    async (req: ConduitRouteParameters) => {
      const admin = req.context!.admin;
      const { name, expiresInDays, password, code } = req.params!;
      const expiresAt = resolveApiTokenExpiry(expiresInDays);
      await requireReauthentication(
        getThrottleStore(grpcSdk),
        req.context as any,
        { password, code },
        req.clientIp,
      );

      // Generate token: cdt_<random-base64url>
      const rawToken = `cdt_${generateRandomToken(32)}`;
      const hashedToken = await hashPassword(rawToken);
      const tokenPrefix = rawToken.substring(0, 12); // "cdt_xxxxxxxx"

      const apiToken = await AdminApiToken.getInstance().create({
        name,
        adminId: admin._id,
        hashedToken,
        tokenPrefix,
        expiresAt,
      });

      return {
        id: apiToken._id,
        name: apiToken.name,
        token: rawToken, // Only returned on creation!
        expiresAt: apiToken.expiresAt,
        createdAt: apiToken.createdAt,
      };
    },
  );
}

/**
 * GET /api-tokens
 * Lists all API tokens for the authenticated admin.
 * Token values are not returned - only metadata.
 */
export function getApiTokensRoute() {
  return new ConduitRoute(
    {
      path: '/api-tokens',
      action: ConduitRouteActions.GET,
      description:
        'List all API tokens for the authenticated admin. Token values are not returned.',
    },
    new ConduitRouteReturnDefinition('GetApiTokens', {
      tokens: [
        {
          _id: ConduitString.Required,
          name: ConduitString.Required,
          tokenPrefix: ConduitString.Required,
          expiresAt: ConduitDate.Optional,
          lastUsedAt: ConduitDate.Optional,
          createdAt: ConduitDate.Required,
        },
      ],
    }),
    async (req: ConduitRouteParameters) => {
      const admin = req.context!.admin;
      const tokens = await AdminApiToken.getInstance().findMany(
        { adminId: admin._id },
        {
          select: '_id name tokenPrefix expiresAt lastUsedAt createdAt',
        },
      );
      return { tokens };
    },
  );
}

/**
 * DELETE /api-tokens/:id
 * Revokes (deletes) an API token.
 * Admins can only revoke their own tokens.
 */
export function deleteApiTokenRoute() {
  return new ConduitRoute(
    {
      path: '/api-tokens/:id',
      action: ConduitRouteActions.DELETE,
      description: 'Revoke an API token. Admins can only revoke their own tokens.',
      urlParams: {
        id: ConduitString.Required,
      },
      errors: [errors.API_TOKEN_NOT_FOUND],
    },
    new ConduitRouteReturnDefinition('DeleteApiToken', {
      message: ConduitString.Required,
    }),
    async (req: ConduitRouteParameters) => {
      const admin = req.context!.admin;
      const { id } = req.params!;

      const deleted = await AdminApiToken.getInstance().deleteOne({
        _id: id,
        adminId: admin._id, // Ensure admin can only delete their own tokens
      });

      if (!deleted.deletedCount) {
        throw new ModuleError(errors.API_TOKEN_NOT_FOUND);
      }

      return { message: 'Token revoked successfully' };
    },
  );
}

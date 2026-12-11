import { Admin, AdminTwoFactorSecret } from '../../models/index.js';
import { isNil } from 'lodash-es';
import { randomBytes } from 'node:crypto';
import {
  adminTokenClaims,
  comparePasswords,
  hashPassword,
  signToken,
} from '../utils/auth.js';
import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteParameters,
  ConduitRouteReturnDefinition,
  type FindOneOptions,
} from '@conduitplatform/grpc-sdk';
import {
  ConduitBoolean,
  ConduitString,
  ConfigController,
  ModuleError,
} from '@conduitplatform/module-tools';
import { ConduitRoute } from '@conduitplatform/hermes';
import { errors } from '../../errors.js';
import {
  getThrottleStore,
  loginFailureKey,
  registerAttempt,
} from '../utils/loginThrottle.js';

// compared against for unknown usernames so the response time is the same
let dummyPasswordHash: Promise<string> | undefined;
function getDummyPasswordHash() {
  dummyPasswordHash ??= hashPassword(
    randomBytes(24).toString('base64url'),
    ConfigController.getInstance().config.auth.hashRounds,
  );
  return dummyPasswordHash;
}

export function getLoginRoute(grpcSdk: ConduitGrpcSdk) {
  return new ConduitRoute(
    {
      path: '/login',
      action: ConduitRouteActions.POST,
      mcp: false,
      rateLimit: { maxRequests: 10, resetInterval: 60 },
      description: `Login endpoint for admin users.`,
      bodyParams: {
        username: ConduitString.Required,
        password: ConduitString.Required,
      },
      errors: [
        errors.USERNAME_AND_PASSWORD_REQUIRED,
        errors.INVALID_ADMIN_CREDENTIALS,
        errors.ADMIN_TWO_FA_NOT_CONFIGURED,
        errors.ADMIN_LOGIN_THROTTLED,
      ],
    },
    new ConduitRouteReturnDefinition('Login', {
      token: ConduitString.Required,
      passwordChangeRequired: ConduitBoolean.Required,
    }),
    async (req: ConduitRouteParameters) => {
      const { username, password } = req.params!;
      if (isNil(username) || isNil(password)) {
        throw new ModuleError(errors.USERNAME_AND_PASSWORD_REQUIRED);
      }

      const store = getThrottleStore(grpcSdk);
      const failKey = loginFailureKey(String(username), req.clientIp);
      await registerAttempt(store, failKey);

      const admin = await Admin.getInstance().findOne(
        { username },
        { select: '+password' },
      );
      const passwordsMatch = await comparePasswords(
        password,
        isNil(admin) ? await getDummyPasswordHash() : admin.password,
      );
      if (isNil(admin) || !passwordsMatch) {
        throw new ModuleError(errors.INVALID_ADMIN_CREDENTIALS);
      }
      await store.del(failKey);
      const passwordChangeRequired = admin.passwordChangeRequired === true;
      if (admin.hasTwoFA) {
        const secret = await AdminTwoFactorSecret.getInstance().findOne(
          { adminId: admin._id },
          { readPreference: 'primary' } satisfies FindOneOptions,
        );
        if (isNil(secret)) throw new ModuleError(errors.ADMIN_TWO_FA_NOT_CONFIGURED);

        const authConfig = ConfigController.getInstance().config.auth;
        const { tokenSecret } = authConfig;
        const token = signToken(
          { ...adminTokenClaims(admin), twoFaRequired: true },
          tokenSecret,
          60,
        );
        return { token, passwordChangeRequired };
      }
      const authConfig = ConfigController.getInstance().config.auth;
      const { tokenSecret, tokenExpirationTime } = authConfig;
      const token = signToken(adminTokenClaims(admin), tokenSecret, tokenExpirationTime);
      return { token, passwordChangeRequired };
    },
  );
}

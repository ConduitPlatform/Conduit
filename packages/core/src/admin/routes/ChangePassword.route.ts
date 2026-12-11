import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteParameters,
  ConduitRouteReturnDefinition,
} from '@conduitplatform/grpc-sdk';
import {
  ConduitString,
  ConfigController,
  ModuleError,
} from '@conduitplatform/module-tools';
import { compare, hash } from 'bcrypt';
import { Admin } from '../../models/index.js';
import { ConduitRoute } from '@conduitplatform/hermes';
import { errors } from '../../errors.js';
import { isNil } from 'lodash-es';
import { adminTokenClaims, signToken } from '../utils/auth.js';
import {
  getThrottleStore,
  loginFailureKey,
  registerAttempt,
} from '../utils/loginThrottle.js';

export function changePasswordRoute(grpcSdk: ConduitGrpcSdk) {
  return new ConduitRoute(
    {
      path: '/change-password',
      action: ConduitRouteActions.UPDATE,
      description: `Changes authenticated admin user's password and returns a new session token. Earlier sessions are invalidated.`,
      mcp: false,
      bodyParams: {
        oldPassword: ConduitString.Required,
        newPassword: ConduitString.Required,
      },
      errors: [
        errors.ADMIN_NOT_FOUND,
        errors.OLD_AND_NEW_PASSWORD_REQUIRED,
        errors.INCORRECT_PASSWORD,
        errors.NEW_PASSWORD_SAME_AS_OLD,
        errors.ADMIN_REAUTH_NOT_ALLOWED_FOR_API_TOKEN,
        errors.ADMIN_LOGIN_THROTTLED,
      ],
    },
    new ConduitRouteReturnDefinition('ChangePassword', {
      message: ConduitString.Required,
      token: ConduitString.Required,
    }),
    async (req: ConduitRouteParameters) => {
      const { oldPassword, newPassword } = req.params!;
      if (req.context?.adminAuthMethod === 'apiToken') {
        throw new ModuleError(errors.ADMIN_REAUTH_NOT_ALLOWED_FOR_API_TOKEN);
      }
      const admin = await Admin.getInstance().findOne(
        { _id: req.context!.admin._id },
        {
          select: '+password',
        },
      );
      if (!admin) {
        throw new ModuleError(errors.ADMIN_NOT_FOUND);
      }

      if (isNil(oldPassword) || isNil(newPassword)) {
        throw new ModuleError(errors.OLD_AND_NEW_PASSWORD_REQUIRED);
      }
      if (newPassword === oldPassword) {
        throw new ModuleError(errors.NEW_PASSWORD_SAME_AS_OLD);
      }

      const authConfig = ConfigController.getInstance().config.auth;
      const store = getThrottleStore(grpcSdk);
      const failKey = loginFailureKey(admin.username, req.clientIp);
      await registerAttempt(store, failKey);
      const passwordsMatch = await compare(oldPassword, admin.password);

      if (!passwordsMatch) {
        throw new ModuleError(errors.INCORRECT_PASSWORD);
      }
      await store.del(failKey);
      const tokenVersion = (admin.tokenVersion ?? 0) + 1;
      await Admin.getInstance().findByIdAndUpdate(admin._id, {
        password: await hash(newPassword, authConfig.hashRounds ?? 11),
        passwordChangeRequired: false,
        tokenVersion,
      });
      const token = signToken(
        adminTokenClaims({ _id: admin._id, tokenVersion }),
        authConfig.tokenSecret,
        authConfig.tokenExpirationTime,
      );
      return { message: 'OK', token };
    },
  );
}

import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteParameters,
  ConduitRouteReturnDefinition,
} from '@conduitplatform/grpc-sdk';
import {
  ConduitBoolean,
  ConduitString,
  ModuleError,
} from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';
import { isNil } from 'lodash-es';
import { Admin, AdminTwoFactorSecret } from '../../models/index.js';
import { ConduitRoute } from '@conduitplatform/hermes';
import { generateSecret, requireReauthentication } from '../utils/auth.js';
import { getThrottleStore } from '../utils/loginThrottle.js';

export function toggleTwoFaRoute(grpcSdk: ConduitGrpcSdk) {
  return new ConduitRoute(
    {
      path: '/toggle-twofa',
      action: ConduitRouteActions.UPDATE,
      mcp: false,
      description:
        'Enables or disables two-factor authentication. The current password is required for both; disabling also requires a code.',
      bodyParams: {
        enableTwoFa: ConduitBoolean.Required,
        password: ConduitString.Optional,
        code: ConduitString.Optional,
      },
      errors: [
        errors.ADMIN_AUTHENTICATION_REQUIRED,
        errors.ADMIN_REAUTH_FAILED,
        errors.ADMIN_REAUTH_NOT_ALLOWED_FOR_API_TOKEN,
        errors.ADMIN_LOGIN_THROTTLED,
      ],
    },
    new ConduitRouteReturnDefinition('ToggleTwoFaResponse', {
      message: ConduitString.Required,
    }),
    async (req: ConduitRouteParameters) => {
      const { enableTwoFa, password, code } = req.params!;
      const admin = req.context!.admin;
      const context = req.context!;

      if (isNil(context) || isNil(admin)) {
        throw new ModuleError(errors.ADMIN_AUTHENTICATION_REQUIRED);
      }
      if (enableTwoFa === true) {
        if (admin.hasTwoFA) {
          return '2FA already enabled';
        }

        await requireReauthentication(
          getThrottleStore(grpcSdk),
          context as any,
          { password },
          req.clientIp,
        );

        const secret = await generateSecret({
          name: 'Conduit',
          account: admin.username,
        });

        await grpcSdk.database!.withOptionalTransaction(async db => {
          await AdminTwoFactorSecret.getInstance().deleteMany(
            {
              adminId: admin._id,
            },
            { transaction: db },
          );

          await AdminTwoFactorSecret.getInstance().create(
            {
              adminId: admin._id,
              secret: secret.secret,
              uri: secret.uri,
              qr: secret.qr,
            },
            { transaction: db },
          );
        });

        return secret.qr.toString();
      } else {
        await requireReauthentication(
          getThrottleStore(grpcSdk),
          context as any,
          { password, code },
          req.clientIp,
        );
        await grpcSdk.database!.withOptionalTransaction(async db => {
          await Admin.getInstance().findByIdAndUpdate(
            admin._id,
            {
              hasTwoFA: false,
            },
            { transaction: db },
          );
          await AdminTwoFactorSecret.getInstance().deleteOne(
            { adminId: admin._id },
            { transaction: db },
          );
        });

        return { message: 'OK' };
      }
    },
  );
}

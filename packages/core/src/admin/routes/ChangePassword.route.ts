import {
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

export function changePasswordRoute() {
  return new ConduitRoute(
    {
      path: '/change-password',
      action: ConduitRouteActions.UPDATE,
      description: `Changes authenticated admin user's password.`,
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
      ],
    },
    new ConduitRouteReturnDefinition('ChangePassword', {
      message: ConduitString.Required,
    }),
    async (req: ConduitRouteParameters) => {
      const { oldPassword, newPassword } = req.params!;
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

      const hashRounds = ConfigController.getInstance().config.auth.hashRounds;
      const passwordsMatch = await compare(oldPassword, admin.password);

      if (!passwordsMatch) {
        throw new ModuleError(errors.INCORRECT_PASSWORD);
      }
      await Admin.getInstance().findByIdAndUpdate(admin._id, {
        password: await hash(newPassword, hashRounds ?? 11),
        passwordChangeRequired: false,
      });
      return { message: 'OK' };
    },
  );
}

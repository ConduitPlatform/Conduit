import { errors } from '../../errors.js';
import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteParameters,
  ConduitRouteReturnDefinition,
} from '@conduitplatform/grpc-sdk';
import { ConduitString } from '@conduitplatform/module-tools';
import { ConduitRoute } from '@conduitplatform/hermes';
import { verify2Fa } from '../utils/auth.js';
import { getThrottleStore } from '../utils/loginThrottle.js';

export function verifyTwoFaRoute(grpcSdk: ConduitGrpcSdk) {
  return new ConduitRoute(
    {
      path: '/verify-twofa',
      action: ConduitRouteActions.POST,
      mcp: false,
      rateLimit: { maxRequests: 10, resetInterval: 60 },
      bodyParams: {
        code: ConduitString.Required,
      },
      errors: [
        errors.ADMIN_TWO_FA_NOT_CONFIGURED,
        errors.ADMIN_TWO_FA_CODE_INVALID,
        errors.ADMIN_LOGIN_THROTTLED,
      ],
    },
    new ConduitRouteReturnDefinition('VerifyTwoFaResponse', {
      token: ConduitString.Required,
    }),
    async (req: ConduitRouteParameters) => {
      const { code } = req.params!;
      const admin = req.context!.admin;
      return await verify2Fa(getThrottleStore(grpcSdk), admin, code, req.clientIp);
    },
  );
}

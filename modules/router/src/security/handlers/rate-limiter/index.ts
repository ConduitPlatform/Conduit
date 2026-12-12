import { Cluster, Redis } from 'ioredis';
import { ConduitGrpcSdk, ConduitError } from '@conduitplatform/grpc-sdk';
import { extractClientIp, HermesErrorCodes } from '@conduitplatform/hermes';
import { ConfigController } from '@conduitplatform/module-tools';
import { isNil } from 'lodash-es';
import { incrementRateLimit } from '../../rateLimit.logic.js';

export class RateLimiter {
  private redisClient: Redis | Cluster;
  private redisErrorLogged = false;

  constructor(private readonly grpcSdk: ConduitGrpcSdk) {
    this.redisClient = this.grpcSdk.redisManager.getClient();
  }

  get limiter() {
    const self = this;
    return (req: any, res: any, next: any) => {
      const config = ConfigController.getInstance().config.rateLimit;
      const prefix = 'limiter';
      const ip = extractClientIp(req.headers, req.socket?.remoteAddress);
      if (req.method === 'OPTIONS') return next();
      incrementRateLimit(self.redisClient, `${prefix}:${ip}`, config.resetInterval)
        .catch(() => null)
        .then(requests => {
          if (isNil(requests)) {
            if (!self.redisErrorLogged) {
              self.redisErrorLogged = true;
              ConduitGrpcSdk.Logger.error(
                `RATE_LIMIT: error with redis when processing limit.`,
              );
            }
            return next();
          }
          self.redisErrorLogged = false;
          if (requests > config.maxRequests) {
            ConduitGrpcSdk.Logger.info(
              `RATE_LIMIT: ${ip} exceeded rate limit, ${requests} consumed.`,
            );
            return next(
              new ConduitError(
                'RATE_LIMIT',
                429,
                'Too Many Requests',
                HermesErrorCodes.RATE_LIMIT_EXCEEDED,
              ),
            );
          }
          next();
        })
        // next() running the rest of the chain must not turn into an unhandled rejection
        .catch(err => ConduitGrpcSdk.Logger.error(err as Error));
    };
  }
}

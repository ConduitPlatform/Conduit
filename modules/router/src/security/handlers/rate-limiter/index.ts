import { Cluster, Redis } from 'ioredis';
import { ConduitGrpcSdk, ConduitError } from '@conduitplatform/grpc-sdk';
import { extractClientIp, HermesErrorCodes } from '@conduitplatform/hermes';
import { ConfigController } from '@conduitplatform/module-tools';
import { isNil } from 'lodash-es';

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
      self.redisClient.incr(`${prefix}:${ip}`, (err, requests) => {
        if (err || isNil(requests) || !requests) {
          if (!self.redisErrorLogged) {
            self.redisErrorLogged = true;
            ConduitGrpcSdk.Logger.error(
              `RATE_LIMIT: error with redis when processing limit.`,
            );
          }
          return next();
        }
        self.redisErrorLogged = false;
        if (requests === 1) {
          // best effort, and not an unhandled rejection if Redis drops the queued command
          self.redisClient
            .expire(`${prefix}:${ip}`, config.resetInterval)
            .catch(() => {});
        }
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
      });
    };
  }
}

import { NextFunction, Response } from 'express';
import { isNil } from 'lodash-es';
import {
  ConduitGrpcSdk,
  ConduitError,
  DatabaseProvider,
  type ModuleErrorDefinition,
  type FindOneOptions,
} from '@conduitplatform/grpc-sdk';
import { authErrors, ConfigController } from '@conduitplatform/module-tools';
import { errors } from '../../../errors.js';
import { Client } from '../../../models/index.js';
import { validateClient } from '../../utils/index.js';
import {
  clientCacheKey,
  normalizeClientId,
  sha256Hex,
} from '../../clientValidation.logic.js';
import { ValidationInterface } from '../../interfaces/ValidationInterface.js';
import { ConduitRequest } from '@conduitplatform/hermes';

/** 401 "Unauthorized" for every client validation failure, tagged with its conduitCode. */
function unauthorized(definition: ModuleErrorDefinition) {
  return new ConduitError('UNAUTHORIZED', 401, 'Unauthorized', definition.conduitCode);
}

export class ClientValidator {
  database: DatabaseProvider;

  constructor(private readonly grpcSdk: ConduitGrpcSdk) {
    this.database = this.grpcSdk.database!;
  }

  async isProd() {
    const isProd = await this.grpcSdk.state?.getKey('isProd');
    if (isNil(isProd)) {
      const config = await ConfigController.getInstance().config;
      const isProd = config.env === 'production';
      await this.grpcSdk.state?.setKey('isProd', isProd ? 'true' : 'false', 5000);
      return isProd;
    }
    return isProd === 'true';
  }

  async middleware(req: ConduitRequest, res: Response, next: NextFunction) {
    if (isNil(req.conduit)) req.conduit = {};
    const { clientid, clientsecret } = req.headers;
    // Exclude webhooks, admin calls and http pings
    if (req.path.indexOf('/hook') === 0 || ['/', '/ready'].includes(req.path)) {
      return next();
    }

    // check gql explorer and swagger access
    if (
      (req.url === '/graphql' ||
        req.url.startsWith('/swagger') ||
        req.url.startsWith('/reference')) &&
      req.method === 'GET'
    ) {
      // disabled swagger and gql explorer access on production
      const isProd = await this.isProd();
      if (isProd) return next(unauthorized(errors.EXPLORER_DISABLED_IN_PRODUCTION));
      return next();
    }

    const securityConfig = ConfigController.getInstance().config.security;
    if (!securityConfig.clientValidation) {
      req.conduit!.clientId = 'anonymous-client';
      delete req.headers.clientsecret;
      delete req.headers.clientid;
      return next();
    }

    const validClientId = normalizeClientId(clientid);
    if (!validClientId) {
      return next(unauthorized(authErrors.CLIENT_ID_MISSING));
    }
    const cacheKey = clientCacheKey(validClientId);

    const key = await this.grpcSdk.state!.getKey(cacheKey);
    if (key) {
      const [_clientsecret, _platform, _domain] = key.split(',');
      const validPlatform = await validateClient(
        req,
        {
          clientSecret: _clientsecret,
          platform: _platform,
          domain: _domain,
        },
        true,
      );
      if (validPlatform) {
        req.conduit!.clientId = validClientId;
        return next();
      }
      // if not valid allow the execution to continue,
      // for the possibility of a secret refresh
    }
    Client.getInstance()
      .findOne({ clientId: validClientId }, {
        select: 'clientSecret platform domain',
        readPreference: 'primary',
      } satisfies FindOneOptions)
      .then(async client => {
        if (isNil(client)) {
          return {
            validated: false,
          };
        }
        return {
          validated: await validateClient(req, client, false),
          client: client,
        };
      })
      .then((valid: ValidationInterface) => {
        if (!valid.validated) {
          throw unauthorized(errors.CLIENT_CREDENTIALS_INVALID);
        }
        delete req.headers.clientsecret;
        req.conduit!.clientId = validClientId;
        // expiry to force key refresh in redis so that keys can be revoked without redis restart
        this.grpcSdk
          .state!.setKey(
            cacheKey,
            `${sha256Hex(clientsecret as string)},${valid.client!.platform},${valid.client!.domain}`,
            100000,
          )
          .catch(() => {}); // a missing cache entry only costs a validation next time
        next();
      })
      .catch(() => {
        next(unauthorized(errors.CLIENT_CREDENTIALS_INVALID));
      });
  }
}

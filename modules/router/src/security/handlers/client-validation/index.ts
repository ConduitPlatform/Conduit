import { NextFunction, Response } from 'express';
import { isNil } from 'lodash-es';
import {
  ConduitGrpcSdk,
  ConduitError,
  DatabaseProvider,
} from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import { Client } from '../../../models/index.js';
import { validateClient } from '../../utils/index.js';
import {
  clientCacheKey,
  normalizeClientId,
  sha256Hex,
} from '../../clientValidation.logic.js';
import { ConduitRequest } from '@conduitplatform/hermes';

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
    let failure: ConduitError | undefined;
    try {
      failure = await this.checkClient(req);
    } catch {
      failure = ConduitError.unauthorized();
    }
    // outside the try: an error thrown further down the chain must not call next again
    return failure ? next(failure) : next();
  }

  /** Returns the error to refuse the request with, or nothing to let it through. */
  private async checkClient(req: ConduitRequest): Promise<ConduitError | undefined> {
    if (isNil(req.conduit)) req.conduit = {};
    const { clientid, clientsecret } = req.headers;
    // Exclude webhooks, admin calls and http pings
    if (req.path.indexOf('/hook') === 0 || ['/', '/ready'].includes(req.path)) {
      return;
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
      if (isProd) return ConduitError.unauthorized();
      return;
    }

    const securityConfig = ConfigController.getInstance().config.security;
    if (!securityConfig.clientValidation) {
      req.conduit!.clientId = 'anonymous-client';
      delete req.headers.clientsecret;
      delete req.headers.clientid;
      return;
    }

    const validClientId = normalizeClientId(clientid);
    if (!validClientId) {
      return ConduitError.unauthorized();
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
        delete req.headers.clientsecret;
        req.conduit!.clientId = validClientId;
        return;
      }
      // if not valid allow the execution to continue,
      // for the possibility of a secret refresh
    }
    const client = await Client.getInstance().findOne(
      { clientId: validClientId },
      'clientSecret platform domain',
    );
    if (isNil(client) || !(await validateClient(req, client, false))) {
      return ConduitError.unauthorized();
    }
    delete req.headers.clientsecret;
    req.conduit!.clientId = validClientId;
    // expiry to force key refresh in redis so that keys can be revoked without redis restart
    // web clients may send no secret: an empty digest never matches one
    const digest = typeof clientsecret === 'string' ? sha256Hex(clientsecret) : '';
    this.grpcSdk
      .state!.setKey(
        cacheKey,
        `${digest},${client.platform},${client.domain ?? ''}`,
        100000,
      )
      .catch(() => {}); // a missing cache entry only costs a validation next time
  }
}

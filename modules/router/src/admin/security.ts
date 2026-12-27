import {
  ConduitGrpcSdk,
  ParsedRouterRequest,
  PlatformTypesEnum,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import { randomBytes } from 'crypto';
import bcrypt from 'bcrypt';
import { Client } from '../models/index.js';
import { isNil } from 'lodash-es';
import { clientCacheKey } from '../security/clientValidation.logic.js';

// The Redis client queues commands without a timeout while Redis is down.
const CACHE_CLEAR_BOUND_MS = 2000;

export class SecurityAdmin {
  constructor(private readonly grpcSdk: ConduitGrpcSdk) {}

  async createSecurityClient(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { platform, domain, notes } = call.request.params!;
    let { alias } = call.request.params!;
    if (!Object.values(PlatformTypesEnum).includes(platform)) {
      throw new ModuleError(errors.PLATFORM_NOT_SUPPORTED);
    }
    if (alias === '') {
      throw new ModuleError(errors.INVALID_CLIENT_ALIAS);
    }
    if (alias) {
      const existingClient = await Client.getInstance().findOne({ alias });
      if (existingClient) {
        throw new ModuleError(errors.CLIENT_ALIAS_TAKEN, `alias '${alias}'`);
      }
    }
    const clientId = randomBytes(15).toString('hex');
    const clientSecret = randomBytes(64).toString('hex');
    const hash = await bcrypt.hash(clientSecret, 10);
    if (!alias) {
      alias = `${platform.toLowerCase()}:${
        platform === 'WEB' ? `${domain}:${clientId}` : clientId
      }`;
    }
    if (platform === PlatformTypesEnum.WEB) {
      this.validateDomain(domain);
    }
    const client = await Client.getInstance().create({
      clientId,
      clientSecret: hash,
      platform,
      domain,
      alias,
      notes,
    });
    ConduitGrpcSdk.Metrics?.increment('security_clients_total', 1, {
      platform: platform.toLowerCase(),
    });
    return { ...client, clientSecret };
  }

  async deleteSecurityClient(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const _id = call.request.params!.id;
    const client = await Client.getInstance().findOne({ _id });
    await Client.getInstance().deleteOne({ _id });
    if (client) await this.forgetClient(client.clientId);
    ConduitGrpcSdk.Metrics?.decrement('security_clients_total');
    return { message: 'Client deleted' };
  }

  async getSecurityClients(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const clients = await Client.getInstance().findMany({});
    return { clients };
  }

  async updateSecurityClient(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { domain, alias, notes } = call.request.params!;
    let client = await Client.getInstance().findOne({
      _id: call.request.params!.id,
    });
    if (isNil(client)) {
      throw new ModuleError(errors.SECURITY_CLIENT_NOT_FOUND);
    }
    if (alias === '') {
      throw new ModuleError(errors.INVALID_CLIENT_ALIAS);
    }
    if (alias && alias !== client.alias) {
      const existingClient = await Client.getInstance().findOne({ alias });
      if (existingClient) {
        throw new ModuleError(errors.CLIENT_ALIAS_TAKEN, `alias '${alias}'`);
      }
    }
    if (client.platform === PlatformTypesEnum.WEB) {
      this.validateDomain(domain);
    }

    client = await Client.getInstance().findByIdAndUpdate(client._id, {
      domain: client.platform === PlatformTypesEnum.WEB ? domain : undefined,
      alias,
      notes,
    });
    await this.forgetClient(client!.clientId);
    return { ...client };
  }

  /** Makes the next request of a client that was changed or deleted read the database. */
  private async forgetClient(clientId: string) {
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timed out')), CACHE_CLEAR_BOUND_MS);
    });
    try {
      await Promise.race([this.grpcSdk.state!.clearKey(clientCacheKey(clientId)), bound]);
    } catch (err) {
      // the database has changed already, and the entry expires by itself
      ConduitGrpcSdk.Logger.warn(
        `Security client ${clientId} may stay valid as it was for up to 100 seconds: ${(err as Error)?.message}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  validateDomain(domain: string) {
    if (!domain || domain === '') throw new ModuleError(errors.CLIENT_DOMAIN_REQUIRED);
    if (domain.replace(/[^*]/g, '').length > 1) {
      throw new ModuleError({
        ...errors.INVALID_CLIENT_DOMAIN,
        message: `Domain must not contain more than one '*' character`,
      });
    }
    const domainPattern = new RegExp(
      '^(?!-)[A-Za-z0-9-]+([\\-\\.]{1}[a-z0-9]+)*\\.[A-Za-z]{2,6}$',
    );
    let comparedDomain = domain;
    if (domain.includes('*')) {
      comparedDomain = comparedDomain.split('*.')[1];
    }
    if (!domainPattern.test(comparedDomain) && domain !== '*')
      throw new ModuleError(errors.INVALID_CLIENT_DOMAIN);
  }
}

import {
  ConduitRouteActions,
  ConduitModel,
  ConduitRouteReturnDefinition,
  ConduitUrlParams,
  ParsedRouterRequest,
  TYPE,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import {
  ConduitBoolean,
  ConduitJson,
  ConduitNumber,
  ConduitObjectId,
  ConduitString,
  ModuleError,
  RoutingManager,
} from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import { randomSecret, sha256Hex } from '../handlers/oidc/tokens.logic.js';
import { OAuthClient, Team } from '../models/index.js';
import { realmsEnabled } from '../utils/realm.js';
import { deleteClientOAuthData, revokeClientGrants } from '../utils/oauthGrants.js';
import {
  buildClientCreate,
  buildClientPatch,
  generateClientId,
  OAuthClientRecord,
  toOAuthClientDto,
} from './oauthClients.logic.js';

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;

const bodyParams = {
  name: ConduitString.Optional,
  logo: ConduitString.Optional,
  redirectUris: [ConduitString.Required],
  allowedScopes: [ConduitString.Required],
  tokenEndpointAuthMethod: ConduitString.Optional,
  firstParty: ConduitBoolean.Optional,
  requirePkce: ConduitBoolean.Optional,
  disabled: ConduitBoolean.Optional,
};

// typed loosely: the model typings treat a field named `type` as the type declaration
const createBodyParams = {
  ...bodyParams,
  name: ConduitString.Required,
  type: ConduitString.Required,
  redirectUris: { type: [TYPE.String], required: true },
} as unknown as ConduitModel;

const routeErrors = [
  errors.OAUTH_CLIENT_NOT_FOUND,
  errors.OAUTH_CLIENT_INVALID,
  errors.OAUTH_CLIENT_NOT_CONFIDENTIAL,
];

/** Realm team id from the path, or null for the global issuer. */
async function resolveScope(teamId: unknown): Promise<string | null> {
  if (teamId === undefined) return null;
  if (!realmsEnabled()) throw new ModuleError(errors.REALMS_DISABLED);
  const team = await Team.getInstance().findOne({ _id: String(teamId) });
  if (!team?.realm?.enabled) throw new ModuleError(errors.REALM_NOT_FOUND);
  return String(team._id);
}

async function findClient(id: string, realm: string | null): Promise<OAuthClient> {
  const client = await OAuthClient.getInstance().findOne({ _id: id });
  if (!client || (client.realm ? String(client.realm) : null) !== realm) {
    throw new ModuleError(errors.OAUTH_CLIENT_NOT_FOUND);
  }
  return client;
}

const dto = (client: unknown) => toOAuthClientDto(client as OAuthClientRecord);

/** Lookup for the OAuth endpoints: the secret hash is selected. */
export async function findOAuthClientByClientId(
  clientId: string,
): Promise<OAuthClient | null> {
  return OAuthClient.getInstance().findOne({ clientId }, { select: '+clientSecretHash' });
}

export class OAuthClientsAdmin {
  declareRoutes(routingManager: RoutingManager, scope: { realms: boolean }) {
    const bases = scope.realms
      ? [{ prefix: '/realms/:teamId/oauth-clients', name: 'Realm', realm: true }]
      : [{ prefix: '/oauth-clients', name: '', realm: false }];
    for (const { prefix, name, realm } of bases) {
      const urlParams: ConduitUrlParams = realm
        ? { teamId: ConduitObjectId.Required }
        : {};
      const idParams = { ...urlParams, id: ConduitObjectId.Required };
      const where = realm ? 'of a realm' : 'of the global issuer';
      const errs = realm
        ? [errors.REALMS_DISABLED, errors.REALM_NOT_FOUND, ...routeErrors]
        : routeErrors;
      routingManager.route(
        {
          path: prefix,
          action: ConduitRouteActions.GET,
          urlParams,
          queryParams: { skip: ConduitNumber.Optional, limit: ConduitNumber.Optional },
          errors: errs,
          name: `List${name}OAuthClients`,
          description: `Lists the OAuth client applications ${where}.`,
        },
        new ConduitRouteReturnDefinition(`List${name}OAuthClients`, {
          clients: { type: [TYPE.JSON], required: true },
          count: ConduitNumber.Required,
        }),
        this.list.bind(this),
      );
      routingManager.route(
        {
          path: prefix,
          action: ConduitRouteActions.POST,
          urlParams,
          bodyParams: createBodyParams,
          errors: errs,
          name: `Create${name}OAuthClient`,
          description: `Creates an OAuth client application ${where}. The secret of a confidential client is returned once.`,
        },
        new ConduitRouteReturnDefinition(`Create${name}OAuthClient`, {
          client: ConduitJson.Required,
          clientSecret: ConduitString.Optional,
        }),
        this.create.bind(this),
      );
      routingManager.route(
        {
          path: `${prefix}/:id`,
          action: ConduitRouteActions.PATCH,
          urlParams: idParams,
          bodyParams,
          errors: errs,
          name: `Update${name}OAuthClient`,
          description: `Updates an OAuth client application ${where}. The type cannot change.`,
        },
        new ConduitRouteReturnDefinition(`Update${name}OAuthClient`, TYPE.JSON),
        this.update.bind(this),
      );
      routingManager.route(
        {
          path: `${prefix}/:id`,
          action: ConduitRouteActions.DELETE,
          urlParams: idParams,
          errors: errs,
          name: `Delete${name}OAuthClient`,
          description: `Deletes an OAuth client application ${where}.`,
        },
        new ConduitRouteReturnDefinition(`Delete${name}OAuthClient`, {
          message: ConduitString.Required,
        }),
        this.remove.bind(this),
      );
      routingManager.route(
        {
          path: `${prefix}/:id/rotate-secret`,
          action: ConduitRouteActions.POST,
          urlParams: idParams,
          errors: errs,
          name: `Rotate${name}OAuthClientSecret`,
          description: `Replaces the secret of a confidential OAuth client ${where}. The new secret is returned once.`,
        },
        new ConduitRouteReturnDefinition(`Rotate${name}OAuthClientSecret`, {
          client: ConduitJson.Required,
          clientSecret: ConduitString.Required,
        }),
        this.rotateSecret.bind(this),
      );
    }
  }

  async list(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { teamId, skip, limit } = call.request.params;
    const realm = await resolveScope(teamId);
    const query = { realm };
    const clients = await OAuthClient.getInstance().findMany(query, {
      skip: Math.max(Number(skip) || 0, 0),
      limit: Math.min(Math.max(Number(limit) || DEFAULT_LIMIT, 1), MAX_LIMIT),
      sort: { createdAt: -1 },
    });
    const count = await OAuthClient.getInstance().countDocuments(query);
    return { clients: clients.map(dto), count };
  }

  async create(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { teamId, ...input } = call.request.params;
    const realm = await resolveScope(teamId);
    const fields = buildClientCreate(input);
    const clientSecret = fields.type === 'confidential' ? randomSecret() : undefined;
    const { type: clientType, ...rest } = fields;
    const client = await OAuthClient.getInstance().create({
      ...rest,
      clientType,
      realm,
      clientId: generateClientId(),
      ...(clientSecret ? { clientSecretHash: sha256Hex(clientSecret) } : {}),
    });
    return { client: dto(client), ...(clientSecret ? { clientSecret } : {}) };
  }

  async update(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { teamId, id, ...input } = call.request.params;
    const realm = await resolveScope(teamId);
    const existing = await findClient(id, realm);
    const patch = buildClientPatch({ type: existing.clientType }, input);
    const updated = await OAuthClient.getInstance().findByIdAndUpdate(id, patch);
    if (patch.disabled === true) await revokeClientGrants(id);
    return dto(updated ?? { ...existing, ...patch });
  }

  async remove(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { teamId, id } = call.request.params;
    const realm = await resolveScope(teamId);
    await findClient(id, realm);
    await OAuthClient.getInstance().deleteOne({ _id: id });
    await deleteClientOAuthData(id);
    return { message: 'OAuth client deleted' };
  }

  async rotateSecret(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { teamId, id } = call.request.params;
    const realm = await resolveScope(teamId);
    const existing = await findClient(id, realm);
    if (existing.clientType !== 'confidential') {
      throw new ModuleError(errors.OAUTH_CLIENT_NOT_CONFIDENTIAL);
    }
    const clientSecret = randomSecret();
    const updated = await OAuthClient.getInstance().findByIdAndUpdate(id, {
      clientSecretHash: sha256Hex(clientSecret),
    });
    return { client: dto(updated ?? existing), clientSecret };
  }
}

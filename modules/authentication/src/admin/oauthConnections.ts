import {
  ConduitGrpcSdk,
  ConduitModel,
  ConduitRouteActions,
  ConduitRouteReturnDefinition,
  ParsedRouterRequest,
  TYPE,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import {
  ConduitBoolean,
  ConduitNumber,
  ConduitObjectId,
  ConduitString,
  ModuleError,
  RoutingManager,
} from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import {
  ExternalIdentity,
  OAuthConnection,
  RealmSettings,
  User,
} from '../models/index.js';
import { CONNECTION_UPDATE_EVENT, REALM_UPDATE_EVENT } from '../constants/index.js';
import { canonicalHostUrl } from '../utils/oauthServer.logic.js';
import { connectionEntriesOf } from '../utils/realm.logic.js';
import { invalidateRealmCache } from '../utils/realm.js';
import { invalidateConnectionCache } from '../handlers/connections/connectionStore.js';
import { OidcClient } from '../handlers/connections/oidcClient.js';
import {
  DiscoveryError,
  normalizeIssuerInput,
  toDiscoverResult,
} from '../handlers/connections/discovery.logic.js';
import { privateHostsAllowed } from '../handlers/connections/ssrf.logic.js';
import {
  buildConnectionCreate,
  buildConnectionPatch,
  ConnectionRecord,
  readIssuerUrl,
  toConnectionDto,
  toExternalIdentityDto,
} from './oauthConnections.logic.js';

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const REALM_PAGE = 100;

// typed loosely: the model typings treat a field named `type` as the type declaration
const writeParams = {
  displayName: ConduitString.Optional,
  icon: ConduitString.Optional,
  type: ConduitString.Optional,
  issuerUrl: ConduitString.Optional,
  clientId: ConduitString.Optional,
  clientSecret: ConduitString.Optional,
  scopes: { type: [TYPE.String], required: false },
  trustEmail: ConduitBoolean.Optional,
  accountLinking: ConduitBoolean.Optional,
  enabled: ConduitBoolean.Optional,
} as unknown as ConduitModel;

const routeErrors = [
  errors.OAUTH_CONNECTION_NOT_FOUND,
  errors.OAUTH_CONNECTION_INVALID,
  errors.OAUTH_CONNECTION_SLUG_TAKEN,
  errors.OAUTH_CONNECTION_HAS_LINKED_USERS,
];

/** Admin CRUD of OAuth connections. Every write publishes on the bus for the replicas. */
export class OAuthConnectionsAdmin {
  constructor(
    private readonly grpcSdk: ConduitGrpcSdk,
    private readonly onChange?: () => void,
    private readonly oidc: OidcClient = new OidcClient(),
    private readonly allowPrivateHosts: () => boolean = () => privateHostsAllowed(),
  ) {}

  declareRoutes(routingManager: RoutingManager) {
    routingManager.route(
      {
        path: '/oauth-connections',
        action: ConduitRouteActions.GET,
        queryParams: { skip: ConduitNumber.Optional, limit: ConduitNumber.Optional },
        errors: routeErrors,
        name: 'ListOAuthConnections',
        description: `Lists the OAuth connections users can log in through. Client secrets are never returned.`,
      },
      new ConduitRouteReturnDefinition('ListOAuthConnections', {
        connections: { type: [TYPE.JSON], required: true },
        count: ConduitNumber.Required,
      }),
      this.list.bind(this),
    );
    routingManager.route(
      {
        path: '/oauth-connections',
        action: ConduitRouteActions.POST,
        bodyParams: {
          ...writeParams,
          slug: ConduitString.Required,
          displayName: ConduitString.Required,
          issuerUrl: ConduitString.Required,
          clientId: ConduitString.Required,
          clientSecret: ConduitString.Required,
        } as unknown as ConduitModel,
        errors: routeErrors,
        name: 'CreateOAuthConnection',
        description: `Creates an OAuth connection. The slug is permanent.`,
      },
      new ConduitRouteReturnDefinition('CreateOAuthConnection', TYPE.JSON),
      this.create.bind(this),
    );
    routingManager.route(
      {
        path: '/oauth-connections/discover',
        action: ConduitRouteActions.POST,
        bodyParams: { issuerUrl: ConduitString.Required },
        errors: [errors.OAUTH_DISCOVERY_FAILED, errors.OAUTH_CONNECTION_INVALID],
        name: 'DiscoverOAuthConnection',
        description: `Fetches and validates the discovery document of an issuer.`,
      },
      new ConduitRouteReturnDefinition('DiscoverOAuthConnection', {
        issuer: ConduitString.Required,
        realm: { type: TYPE.String, required: false },
        authorizationEndpoint: ConduitString.Required,
        tokenEndpoint: ConduitString.Required,
        userinfoEndpoint: ConduitString.Optional,
        jwksUri: ConduitString.Required,
        scopesSupported: { type: [TYPE.String], required: false },
      }),
      this.discover.bind(this),
    );
    routingManager.route(
      {
        path: '/oauth-connections/:id',
        action: ConduitRouteActions.PATCH,
        urlParams: { id: ConduitObjectId.Required },
        bodyParams: writeParams,
        errors: routeErrors,
        name: 'UpdateOAuthConnection',
        description: `Updates an OAuth connection. The slug cannot change, the issuer cannot change once users are linked, the client secret is write-only.`,
      },
      new ConduitRouteReturnDefinition('UpdateOAuthConnection', TYPE.JSON),
      this.update.bind(this),
    );
    routingManager.route(
      {
        path: '/oauth-connections/:id',
        action: ConduitRouteActions.DELETE,
        urlParams: { id: ConduitObjectId.Required },
        errors: routeErrors,
        name: 'DeleteOAuthConnection',
        description: `Deletes an OAuth connection, unlinking its identities and removing it from every realm.`,
      },
      new ConduitRouteReturnDefinition('DeleteOAuthConnection', {
        message: ConduitString.Required,
      }),
      this.remove.bind(this),
    );
    routingManager.route(
      {
        path: '/users/:id/external-identities',
        action: ConduitRouteActions.GET,
        urlParams: { id: ConduitObjectId.Required },
        errors: [errors.USER_NOT_FOUND],
        name: 'ListUserExternalIdentities',
        description: `Lists the external identities linked to a user.`,
      },
      new ConduitRouteReturnDefinition('ListUserExternalIdentities', {
        identities: { type: [TYPE.JSON], required: true },
      }),
      this.listIdentities.bind(this),
    );
    routingManager.route(
      {
        path: '/users/:id/external-identities/:identityId',
        action: ConduitRouteActions.DELETE,
        urlParams: { id: ConduitObjectId.Required, identityId: ConduitObjectId.Required },
        errors: [errors.USER_NOT_FOUND, errors.EXTERNAL_IDENTITY_NOT_FOUND],
        name: 'DeleteUserExternalIdentity',
        description: `Unlinks an external identity from a user.`,
      },
      new ConduitRouteReturnDefinition('DeleteUserExternalIdentity', {
        message: ConduitString.Required,
      }),
      this.removeIdentity.bind(this),
    );
  }

  private async hostUrl(): Promise<string> {
    return canonicalHostUrl((await this.grpcSdk.config.get('router'))?.hostUrl);
  }

  private async dto(connection: ConnectionRecord, hostUrl: string) {
    const linkedUsers = await ExternalIdentity.getInstance().countDocuments({
      connection: String(connection._id),
    });
    return toConnectionDto(connection, { hostUrl, linkedUsers });
  }

  private async find(id: string): Promise<OAuthConnection> {
    const connection = await OAuthConnection.getInstance().findOne(
      { _id: id },
      { select: '+clientSecret' },
    );
    if (!connection) throw new ModuleError(errors.OAUTH_CONNECTION_NOT_FOUND);
    return connection;
  }

  /** Every replica clears its connection cache and refreshes routes on this event. */
  private notifyChange() {
    invalidateConnectionCache();
    this.grpcSdk.bus?.publish(CONNECTION_UPDATE_EVENT, '{}');
    this.onChange?.();
  }

  async list(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { skip, limit } = call.request.params;
    const connections = await OAuthConnection.getInstance().findMany(
      {},
      {
        select: '+clientSecret',
        skip: Math.max(Number(skip) || 0, 0),
        limit: Math.min(Math.max(Number(limit) || DEFAULT_LIMIT, 1), MAX_LIMIT),
        sort: { createdAt: -1 },
      },
    );
    const count = await OAuthConnection.getInstance().countDocuments({});
    const hostUrl = await this.hostUrl();
    return {
      connections: await Promise.all(connections.map(c => this.dto(c, hostUrl))),
      count,
    };
  }

  async create(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const fields = buildConnectionCreate(call.request.params, {
      allowPrivateHosts: this.allowPrivateHosts(),
    });
    const taken = await OAuthConnection.getInstance().findOne({ slug: fields.slug });
    if (taken) throw new ModuleError(errors.OAUTH_CONNECTION_SLUG_TAKEN);
    const created = await OAuthConnection.getInstance().create(fields);
    this.notifyChange();
    return this.dto(
      { ...created, clientSecret: fields.clientSecret },
      await this.hostUrl(),
    );
  }

  async update(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id, ...input } = call.request.params;
    const existing = await this.find(id);
    const { patch, issuerChanged } = buildConnectionPatch(existing, input, {
      allowPrivateHosts: this.allowPrivateHosts(),
    });
    if (issuerChanged) {
      const linked = await ExternalIdentity.getInstance().countDocuments({
        connection: String(existing._id),
      });
      if (linked > 0) throw new ModuleError(errors.OAUTH_CONNECTION_HAS_LINKED_USERS);
    }
    await OAuthConnection.getInstance().findByIdAndUpdate(id, patch);
    this.notifyChange();
    return this.dto(await this.find(id), await this.hostUrl());
  }

  async remove(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id } = call.request.params;
    const existing = await this.find(id);
    await ExternalIdentity.getInstance().deleteMany({ connection: String(existing._id) });
    await OAuthConnection.getInstance().deleteOne({ _id: id });
    await this.pruneFromRealms(String(existing._id));
    this.notifyChange();
    return { message: 'OAuth connection deleted' };
  }

  /** Realms that allowed the connection stop listing it (JSON, so no query can find them). */
  private async pruneFromRealms(connectionId: string) {
    let changed = false;
    for (let skip = 0; ; skip += REALM_PAGE) {
      const page = await RealmSettings.getInstance().findMany(
        {},
        { select: '_id strategies', skip, limit: REALM_PAGE, sort: { _id: 1 } },
      );
      for (const realm of page) {
        const entries = connectionEntriesOf(realm.strategies?.connections);
        const kept = entries.filter(entry => entry.connection !== connectionId);
        if (kept.length === entries.length) continue;
        await RealmSettings.getInstance().findByIdAndUpdate(realm._id, {
          strategies: { ...realm.strategies, connections: kept },
        });
        changed = true;
      }
      if (page.length < REALM_PAGE) break;
    }
    if (changed) {
      invalidateRealmCache();
      this.grpcSdk.bus?.publish(REALM_UPDATE_EVENT, JSON.stringify({}));
    }
  }

  async discover(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const issuerUrl = readIssuerUrl(
      normalizeIssuerInput(String(call.request.params.issuerUrl ?? '')),
      this.allowPrivateHosts(),
    );
    try {
      return toDiscoverResult(await this.oidc.fetchDiscovery(issuerUrl));
    } catch (e) {
      if (e instanceof DiscoveryError) {
        throw new ModuleError(errors.OAUTH_DISCOVERY_FAILED, e.message);
      }
      throw e;
    }
  }

  private async requireUser(id: string) {
    const user = await User.getInstance().findOne({ _id: id }, { select: '_id' });
    if (!user) throw new ModuleError(errors.USER_NOT_FOUND);
  }

  async listIdentities(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id } = call.request.params;
    await this.requireUser(id);
    const identities = await ExternalIdentity.getInstance().findMany(
      { user: id },
      { sort: { linkedAt: -1 } },
    );
    const connectionIds = [
      ...new Set(identities.map(identity => String(identity.connection))),
    ];
    const connections = connectionIds.length
      ? await OAuthConnection.getInstance().findMany({ _id: { $in: connectionIds } })
      : [];
    const byId = new Map(
      connections.map(connection => [String(connection._id), connection]),
    );
    return {
      identities: identities.map(identity =>
        toExternalIdentityDto(identity, byId.get(String(identity.connection)) ?? null),
      ),
    };
  }

  async removeIdentity(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id, identityId } = call.request.params;
    await this.requireUser(id);
    const identity = await ExternalIdentity.getInstance().findOne({
      _id: identityId,
      user: id,
    });
    if (!identity) throw new ModuleError(errors.EXTERNAL_IDENTITY_NOT_FOUND);
    await ExternalIdentity.getInstance().deleteOne({ _id: identityId });
    return { message: 'External identity unlinked' };
  }
}

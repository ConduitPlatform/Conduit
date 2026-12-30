import {
  ConduitGrpcSdk,
  DatabaseProvider,
  GrpcCallback,
  hasConduitCode,
  parseErrorPayload,
  GrpcRequest,
  GrpcResponse,
  HealthCheckStatus,
  Indexable,
  Query,
  SetConfigRequest,
  SetConfigResponse,
} from '@conduitplatform/grpc-sdk';
import path from 'path';
import { isEmpty, isNil } from 'lodash-es';
import { status } from '@grpc/grpc-js';
import AppConfigSchema, { Config } from './config/index.js';
import { AdminHandlers } from './admin/index.js';
import { AuthenticationRoutes } from './routes/index.js';
import * as models from './models/index.js';
import { Token, User } from './models/index.js';
import { AuthUtils } from './utils/index.js';
import { purgeExpiredLinkProofs } from './handlers/realmDiscovery.js';
import { CONNECTION_UPDATE_EVENT, REALM_UPDATE_EVENT } from './constants/index.js';
import { invalidateConnectionCache } from './handlers/connections/connectionStore.js';
import { v4 as uuid } from 'uuid';
import {
  AnonymousUserCreateRequest,
  CreateTeamRequest,
  GetRealmSettingsRequest,
  GetTeamRequest,
  GetUserRequest,
  GetUserResponse,
  InvitationDeleteRequest,
  InvitationDeleteResponse,
  InviteUserToTeamRequest,
  InviteUserToTeamResponse,
  ModifyTeamMembersRequest,
  RealmMembershipRequest,
  RealmResponse,
  SetTeamRealmRequest,
  Team as GrpcTeam,
  TeamDeleteRequest,
  TeamDeleteResponse,
  UnsetTeamRealmRequest,
  UnsetTeamRealmResponse,
  UpdateTeamRequest,
  UserChangeEmail,
  UserChangeEmailResponse,
  UserChangePass,
  UserCreateByUsernameRequest,
  UserCreateRequest,
  UserCreateResponse,
  UserDeleteRequest,
  UserDeleteResponse,
  UserLoginRequest,
  UserLoginResponse,
  UserModifyStatusRequest,
  UserModifyStatusResponse,
  ValidateAccessTokenRequest,
  ValidateAccessTokenResponse,
  ValidateAccessTokenResponse_Status,
} from './protoTypes/authentication.js';
import { Empty } from './protoTypes/google/protobuf/empty.js';
import { runMigrations } from './migrations/index.js';
import metricsSchema from './metrics/index.js';
import { TokenProvider } from './handlers/tokenProvider.js';
import {
  AccessTokenVerifier,
  authErrors,
  ConduitActiveSchema,
  ConfigController,
  convictConfigParser,
  createParsedRouterRequest,
  grpcCallbackError,
  ManagedModule,
  ModuleError,
  RoutingManager,
  sanitizeDocumentsForExport,
  type ExportableResource,
  type ExportResult,
  type ImportResult,
} from '@conduitplatform/module-tools';
import {
  ensureAccessTokenJwtSecret,
  isConfigMissingError,
  type PersistedConfigRead,
} from './utils/jwtSecret.js';
import { reconcileSharedAccessTokenJwtSecret } from './utils/jwtSecretReconciler.js';
import { reconcileSharedSigningKeys } from './utils/signingReconciler.js';
import { reconcileOidcSigningKeys } from './utils/oidcSigningReconciler.js';
import {
  oidcKeysRequired,
  prepareOAuthServerConfigUpdate,
} from './utils/oauthServer.logic.js';
import { configureSessionServicesFromSdk } from './utils/sessionServices.js';
import { deleteSessionTokens, purgeAllSessionTokens } from './utils/sessionRevocation.js';
import {
  deleteUserOAuthData,
  revokeGlobalGrants,
  revokeUserGrants,
} from './utils/oauthGrants.js';
import { getUserHandler, resolveUserById } from './utils/userResolver.js';
import { invalidateTeamClaims } from './utils/teamClaims.js';
import {
  clampRefreshMaxLifetime,
  prepareSessionConfigUpdate,
  sessionModeConfigError,
} from './utils/sessionConfig.logic.js';
import { TeamsAdmin } from './admin/team.js';
import { User as UserAuthz } from './authz/index.js';
import { handleAuthentication } from './routes/middleware.js';
import { fileURLToPath } from 'node:url';
import { TeamsHandler } from './handlers/team.js';
import { sendEmailVerification } from './handlers/emailVerification.js';
import { validateAppleClients } from './handlers/oauth2/utils/validateAppleClients.js';
import { totpIssuerConfigError } from './handlers/totpIssuer.js';
import {
  expiredMagicLinksQuery,
  magicLinkExpiryError,
} from './handlers/magicLink.logic.js';
import {
  assertAnonymousRealmAllowed,
  assertAnonymousUserInRealm,
  grantHomeMembership,
  homeRealmFields,
  realmIdOf,
  resolveRealmFromSlug,
  rollbackUserOnFailure,
  scopedUserQuery,
} from './handlers/realmRequest.js';
import {
  assertNoNestedRealm,
  accountLinkOffered,
  countIdentifierCollisions,
  deleteUserRealmMemberships,
  deleteUserRelations,
  getRealmSlugById,
  identityMode,
  identityModeConfigError,
  identityModeRevertBlockedMessage,
  invalidateRealmCache,
  isGlobalRealmScope,
  isIdentityModeRevertTransition,
  isRealmsDisableTransition,
  realmsDisableBlockedMessage,
  realmsEnabled,
  resolveTeamRealm,
  identifierQuery,
  realmPrincipalClash,
  uniqueIdentifierQuery,
} from './utils/realm.js';
import {
  collectTeamSubtreeIds,
  collectTeamUserIds,
  revokeOrphanedGuests,
} from './utils/teamRealm.js';
import { RealmsAdmin } from './admin/realm.js';
import { errors } from './errors.js';
import {
  assertTeamId,
  assertUserId,
  buildSetRealmParams,
  assertGrantMembershipAllowed,
  parseMembershipType,
  parseOptionalMembershipType,
  toGrpcTeam,
  toRealmResponse,
} from './utils/realmGrpc.logic.js';
import { buildTeamRealmExports, importTeamRealms } from './utils/realmExport.js';
import { ImportTally } from './utils/realmExport.logic.js';
import { deleteUserExternalIdentities } from './handlers/connections/connectionStore.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

type TeamRealmMove = { oldRealmId: string | null; movedUserIds: string[] };

type ImportedTeam = {
  name: string;
  parentTeamName?: string;
  isDefault?: boolean;
  realm?: unknown;
  realmSettings?: unknown;
};

export default class Authentication extends ManagedModule<Config> {
  configSchema = AppConfigSchema;
  service = {
    protoPath: path.resolve(__dirname, 'authentication.proto'),
    protoDescription: 'authentication.Authentication',
    functions: {
      userLogin: this.userLogin.bind(this),
      userModifyStatus: this.userModifyStatus.bind(this),
      userCreate: this.userCreate.bind(this),
      userCreateByUsername: this.userCreateByUsername.bind(this),
      anonymousUserCreate: this.anonymousUserCreate.bind(this),
      changePass: this.changePass.bind(this),
      changeEmail: this.changeEmail.bind(this),
      userDelete: this.userDelete.bind(this),
      getTeam: this.getTeam.bind(this),
      createTeam: this.createTeam.bind(this),
      teamDelete: this.teamDelete.bind(this),
      validateAccessToken: this.validateAccessToken.bind(this),
      getUser: this.getUser.bind(this),
      addTeamMembers: this.addTeamMembers.bind(this),
      removeTeamMembers: this.removeTeamMembers.bind(this),
      invitationDelete: this.invitationDelete.bind(this),
      inviteUserToTeam: this.inviteUserToTeam.bind(this),
      updateTeam: this.updateTeam.bind(this),
      setTeamRealm: this.setTeamRealm.bind(this),
      getRealmSettings: this.getRealmSettings.bind(this),
      unsetTeamRealm: this.unsetTeamRealm.bind(this),
      grantRealmMembership: this.grantRealmMembership.bind(this),
      revokeRealmMembership: this.revokeRealmMembership.bind(this),
    },
  };
  protected metricsSchema = metricsSchema;
  private adminRouter: AdminHandlers;
  private userRouter: AuthenticationRoutes;
  private database: DatabaseProvider;
  private refreshAppRoutesTimeout: NodeJS.Timeout | null = null;
  private pendingAllowedScopes: string[] | undefined;
  private tokenCleanupInterval: ReturnType<typeof setInterval> | null = null;
  private monitorsActive = false;
  private realmBusSubscribed = false;

  constructor(peerManifestRoot?: string) {
    super('authentication', peerManifestRoot);
    this.updateHealth(HealthCheckStatus.UNKNOWN, true);
  }

  async onServerStart() {
    await this.awaitPeersFromManifest();
    this.defineUserResource();
    this.database = this.grpcSdk.database!;
    TokenProvider.getInstance(this.grpcSdk);
    // session registry, user cache and team claim cache (lazy: Redis may not be up yet)
    configureSessionServicesFromSdk(this.grpcSdk);
    // this module owns the users: hydrate them locally instead of through its own rpc
    RoutingManager.setUserResolver(resolveUserById);
    await this.registerSchemas();
    this.subscribeToRealmUpdates();
    // before the migrations, which clear columns that used to be required
    for (const model of Object.values(models)) {
      const modelInstance = model.getInstance();
      if (
        Object.keys((modelInstance as ConduitActiveSchema<typeof modelInstance>).fields)
          .length === 0
      )
        continue;
      await this.database.migrate(modelInstance.name);
    }
    await runMigrations(this.grpcSdk);
  }

  // Framework export/import (GitOps)
  protected getExportableResources(): ExportableResource[] {
    return [
      {
        type: 'teams',
        description:
          'Team structure (name, parent, isDefault, realm and realm settings). ' +
          'Realm import: the file is the source of truth for the realms it enables ' +
          '(a realm team without realmSettings is reset to the defaults); a file with ' +
          'realm.enabled false leaves a realm that exists in the database alone ' +
          '(demote it explicitly). Secrets are never exported or imported. Trusted home ' +
          'realms are exported as slugs, or unresolved:<id> when the id is no enabled ' +
          'realm; an unresolved entry fails closed on import (the stored list is kept, ' +
          'or guests are disabled for a new realm) and is reported per team.',
        priority: 35,
      },
    ];
  }

  protected async exportResources(resourceTypes?: string[]): Promise<ExportResult> {
    if (!this.database) return {};
    if (resourceTypes && resourceTypes.length > 0 && !resourceTypes.includes('teams'))
      return {};
    const teamModel = models.Team.getInstance(this.database);
    const teams = (await teamModel.findMany({})) as (Indexable & {
      parentTeam?: string;
      name: string;
    })[];
    const parentIds = [
      ...new Set(teams.map(t => t.parentTeam).filter(Boolean)),
    ] as string[];
    const parentTeams = parentIds.length
      ? await teamModel.findMany({ _id: { $in: parentIds } })
      : [];
    const parentNameById = new Map(
      (parentTeams as Indexable[]).map((p: Indexable) => [p._id, p.name]),
    );
    const realmExports = await buildTeamRealmExports(teams);
    const forExport = teams.map(t => {
      const { _id, parentTeam, createdAt, updatedAt, ...rest } = t;
      // realm marker and non-secret settings (secrets export as null)
      const out = { ...rest, ...realmExports.get(String(_id)) };
      if (parentTeam && parentNameById.has(parentTeam)) {
        (out as Indexable).parentTeamName = parentNameById.get(parentTeam);
      }
      return out;
    });
    return { teams: sanitizeDocumentsForExport(forExport as Record<string, unknown>[]) };
  }

  protected async importResources(data: ExportResult): Promise<ImportResult> {
    if (!this.database) return {};
    const result: ImportResult = {
      teams: { created: 0, updated: 0, failed: 0, errors: [] },
    };
    // every record is counted once, whatever step it fails in
    const tally = new ImportTally(result.teams);
    const teamModel = models.Team.getInstance(this.database);
    const teams = (data.teams ?? []) as ImportedTeam[];
    await this.importTeams(teamModel, teams, tally);
    await this.importTeamParents(teamModel, teams, tally);
    // realms need the final team tree (a realm is top-level) and never import secrets
    const realmsChanged = await importTeamRealms(this.grpcSdk, teams, tally);
    if (realmsChanged) this.notifyRealmsImported();
    return result;
  }

  private async importTeams(
    teamModel: models.Team,
    teams: ImportedTeam[],
    tally: ImportTally,
  ) {
    for (const [index, rec] of teams.entries()) {
      const name = rec.name;
      if (name == null || name === '') {
        tally.failed(index, 'Missing name');
        continue;
      }
      try {
        const existing = await teamModel.findOne({ name });
        if (existing) {
          await teamModel.updateOne({ name }, { isDefault: rec.isDefault ?? false });
          tally.updated(index);
        } else {
          await teamModel.create({ name, isDefault: rec.isDefault ?? false });
          tally.created(index);
        }
      } catch (e) {
        tally.failed(index, `${name}: ${parseErrorPayload(e).message}`);
      }
    }
  }

  private async importTeamParents(
    teamModel: models.Team,
    teams: ImportedTeam[],
    tally: ImportTally,
  ) {
    for (const [index, rec] of teams.entries()) {
      if (!rec.parentTeamName) continue;
      try {
        const parent = await teamModel.findOne(
          { name: rec.parentTeamName },
          { readPreference: 'primary' },
        );
        if (parent) {
          const child = await teamModel.findOne({ name: rec.name });
          if (child) {
            // a realm stays top-level and never contains or sits inside another realm
            await assertNoNestedRealm(String(child._id), String(parent._id));
          }
          await teamModel.updateOne(
            { name: rec.name },
            { parentTeam: (parent as Indexable)._id },
          );
        }
      } catch (e) {
        // a missing parent is ignored (as before); a realm that would nest is reported
        if (e instanceof ModuleError) {
          tally.failed(index, `${rec.name}: parent: ${parseErrorPayload(e).message}`);
        }
      }
    }
  }

  private notifyRealmsImported() {
    invalidateRealmCache();
    this.ensureOidcSigningKeys(true).catch(err =>
      ConduitGrpcSdk.Logger.error(err as Error),
    );
    this.grpcSdk.bus?.publish(REALM_UPDATE_EVENT, JSON.stringify({ import: true }));
    if (ConfigController.getInstance().config?.active) this.refreshAppRoutes();
  }

  /**
   * Refuses config updates that would leave the realm data in an unsafe state, checked here
   * and not in `preConfig`, which also runs for config updates received from the bus and for
   * the startup reconciliation, where a throw would not reach the caller of the update:
   *  - an identity mode that is not `shared` or `isolated` (INVALID_ARGUMENT): checked here
   *    so the refusal reaches the caller (preConfig also refuses it, for the other paths);
   *    the same goes for a magic_link.expiry_period outside 1 ms to one day and for an
   *    empty or over-long twoFa issuer or allowedIssuers entry; and for an invalid session
   *    configuration (jwt mode access expiry outside 60 s to 5 min, refresh maxLifetime
   *    below the refresh expiryPeriod), validated against the config the update results in;
   *  - switching the realms feature off while enabled realm teams exist (the "flag off = no
   *    realm data" invariant): demote them first;
   *  - returning the identity mode from isolated to shared while an identifier is held by
   *    more than one account (identifiers would become ambiguous). The computed mode decides,
   *    so switching realms or teams off while isolated is checked the same way.
   * The database is only queried on those transitions.
   */
  async setConfig(
    call: GrpcRequest<SetConfigRequest>,
    callback: GrpcResponse<SetConfigResponse>,
  ) {
    let incoming: Partial<Config> | undefined;
    try {
      incoming = JSON.parse(call.request.newConfig);
    } catch {
      // malformed JSON is reported by the base implementation
    }
    const incomingTeams = incoming?.teams;
    const currentConfig = ConfigController.getInstance().config;
    const sessionUpdate = incoming
      ? prepareSessionConfigUpdate(currentConfig, incoming)
      : { error: null, incoming };
    const oauthUpdate = incoming
      ? prepareOAuthServerConfigUpdate(
          currentConfig,
          sessionUpdate.incoming ?? incoming,
          incoming.oauthServer?.enabled === true
            ? (await this.grpcSdk.config.get('router'))?.hostUrl
            : undefined,
        )
      : { error: null, incoming };
    if (oauthUpdate.error !== null && oauthUpdate.hostError) {
      return callback(
        grpcCallbackError({
          ...errors.OAUTH_ISSUER_HOST_INVALID,
          message: oauthUpdate.error,
        }),
      );
    }
    const configError =
      identityModeConfigError(incomingTeams?.realms?.identityMode) ??
      magicLinkExpiryError(incoming?.magic_link?.expiry_period) ??
      sessionUpdate.error ??
      oauthUpdate.error ??
      totpIssuerConfigError(incoming?.twoFa);
    if (configError) {
      return callback(
        grpcCallbackError({ ...errors.AUTH_CONFIG_INVALID, message: configError }),
      );
    }
    // server-managed fields (tokenVersion, signing) and the keypair minted on a switch to
    // jwt mode are applied to the update before it is merged
    const preparedIncoming = oauthUpdate.incoming ?? sessionUpdate.incoming;
    if (incoming && preparedIncoming !== incoming) {
      call.request.newConfig = JSON.stringify(preparedIncoming);
    }
    const previousTeams = currentConfig?.teams;
    if (isIdentityModeRevertTransition(previousTeams, incomingTeams)) {
      try {
        const collisions = await countIdentifierCollisions();
        const blocked = identityModeRevertBlockedMessage(collisions.total);
        if (blocked) {
          return callback(
            grpcCallbackError({
              ...errors.IDENTITY_MODE_REVERT_BLOCKED,
              message: blocked,
            }),
          );
        }
      } catch (e) {
        return callback(
          grpcCallbackError(e, {
            ...errors.AUTH_OPERATION_FAILED,
            message: 'Could not verify identifier uniqueness',
          }),
        );
      }
    }
    if (isRealmsDisableTransition(previousTeams, incomingTeams)) {
      try {
        const enabledRealmsQuery: Indexable = { 'realm.enabled': true };
        const enabledRealms =
          await models.Team.getInstance().countDocuments(enabledRealmsQuery);
        const blocked = realmsDisableBlockedMessage(enabledRealms);
        if (blocked) {
          return callback(
            grpcCallbackError({ ...errors.REALMS_DISABLE_BLOCKED, message: blocked }),
          );
        }
      } catch (e) {
        return callback(
          grpcCallbackError(e, {
            ...errors.AUTH_OPERATION_FAILED,
            message: 'Could not verify that no enabled realms exist',
          }),
        );
      }
    }
    const previousMode = currentConfig?.accessTokens?.mode ?? 'session';
    const globalOAuthDisabled =
      currentConfig?.oauthServer?.enabled === true &&
      incoming?.oauthServer?.enabled === false;
    // sessions created from here on belong to the new mode and survive the purge
    const switchAt = new Date();
    let nextMode: string | undefined;
    // lodash merge combines arrays by index, a shorter list would not shrink: preConfig
    // puts the update's list back. Set right before the (synchronous) merge, never kept.
    this.pendingAllowedScopes = Array.isArray(incoming?.oauthServer?.allowedScopes)
      ? [...incoming.oauthServer.allowedScopes]
      : undefined;
    try {
      await super.setConfig(call, (error, response) => {
        if (!error) {
          try {
            // the config the update resulted in (the applied one may still be queued)
            nextMode = JSON.parse(response?.updatedConfig ?? '{}')?.accessTokens?.mode;
          } catch {
            nextMode = undefined;
          }
        }
        return callback(error, response);
      });
    } finally {
      this.pendingAllowedScopes = undefined;
    }
    if (
      incoming?.oauthServer?.enabled === true &&
      ConfigController.getInstance().config?.oauthServer?.enabled === true
    ) {
      // keys are minted only by the locked reconciler, right after the config persisted
      await this.ensureOidcSigningKeys(true).catch(e =>
        ConduitGrpcSdk.Logger.error(
          `Failed to ensure the OIDC signing keys: ${parseErrorPayload(e).message}`,
        ),
      );
    }
    if (nextMode && nextMode !== previousMode) {
      await this.invalidateSessionsOnModeSwitch(previousMode, nextMode, switchAt);
    }
    if (
      globalOAuthDisabled &&
      ConfigController.getInstance().config?.oauthServer?.enabled === false
    ) {
      await revokeGlobalGrants().catch(e =>
        ConduitGrpcSdk.Logger.error(
          `Failed to revoke global OAuth grants: ${parseErrorPayload(e).message}`,
        ),
      );
    }
  }

  /**
   * A mode switch (tokenVersion was bumped by prepareSessionConfigUpdate, which already
   * rejects every token of the old mode) also drops the old mode's server state: all
   * access and refresh token rows go in batches and their sessions are revoked in the
   * registry. Everybody has to log in again. Failures are logged: the switch itself stands.
   */
  private async invalidateSessionsOnModeSwitch(from: string, to: string, switchAt: Date) {
    try {
      const sessions = await purgeAllSessionTokens(
        `mode switch ${from} -> ${to}`,
        switchAt,
      );
      ConduitGrpcSdk.Logger.info(
        `Access token mode switched from ${from} to ${to}: ${sessions} session(s) revoked`,
      );
    } catch (e) {
      ConduitGrpcSdk.Logger.error(
        `Failed to invalidate sessions after the access token mode switch: ${parseErrorPayload(e).message}`,
      );
    }
  }

  async preConfig(config: Config) {
    if (this.configInitialized) {
      ensureAccessTokenJwtSecret(config);
    }
    if (this.pendingAllowedScopes) {
      config.oauthServer.allowedScopes = this.pendingAllowedScopes;
      this.pendingAllowedScopes = undefined;
    }
    if (config.captcha?.hasOwnProperty('provider')) {
      delete (config as Config & { captcha: { provider?: string } }).captcha.provider;
    }
    if (config.captcha?.hasOwnProperty('secretKey')) {
      delete (config as Config & { captcha: { secretKey?: string } }).captcha.secretKey;
    }
    if (
      (
        config.accessTokens
          .cookieOptions as (typeof config.accessTokens)['cookieOptions'] & {
          maxAge?: number;
        }
      ).maxAge
    ) {
      delete (
        config.accessTokens
          .cookieOptions as (typeof config.accessTokens)['cookieOptions'] & {
          maxAge?: number;
        }
      )['maxAge'];
    }
    if (
      (
        config.refreshTokens
          .cookieOptions as (typeof config.accessTokens)['cookieOptions'] & {
          maxAge?: number;
        }
      ).maxAge
    ) {
      delete (
        config.refreshTokens
          .cookieOptions as (typeof config.refreshTokens)['cookieOptions'] & {
          maxAge?: number;
        }
      )['maxAge'];
    }

    if (config.apple?.clients) {
      validateAppleClients(config.apple.clients);
    }

    const modeError = identityModeConfigError(config.teams?.realms?.identityMode);
    if (modeError)
      throw new ModuleError({ ...errors.AUTH_CONFIG_INVALID, message: modeError });
    const expiryError = magicLinkExpiryError(config.magic_link?.expiry_period);
    if (expiryError)
      throw new ModuleError({ ...errors.AUTH_CONFIG_INVALID, message: expiryError });
    const issuerError = totpIssuerConfigError(config.twoFa);
    if (issuerError)
      throw new ModuleError({ ...errors.AUTH_CONFIG_INVALID, message: issuerError });
    // an install whose refresh expiryPeriod exceeds the (new) 30 day default maxLifetime
    // must keep starting: raise the cap instead of rejecting
    const clamp = clampRefreshMaxLifetime(config.refreshTokens);
    if (clamp.clamped) {
      ConduitGrpcSdk.Logger.warn(
        `refreshTokens.maxLifetime is below refreshTokens.expiryPeriod; using ${clamp.maxLifetime} ms`,
      );
      config.refreshTokens.maxLifetime = clamp.maxLifetime!;
    }
    const sessionError = sessionModeConfigError(config);
    if (sessionError)
      throw new ModuleError({ ...errors.AUTH_CONFIG_INVALID, message: sessionError });

    return config;
  }

  async onConfig() {
    const config = ConfigController.getInstance().config;
    // realm contexts embed the global config (inherited OAuth credentials, local
    // verification...), so any config change, a credential rotation included, must
    // rebuild them (this also drops the per-realm OAuth settings)
    invalidateRealmCache();
    await this.ensureSharedAccessTokenJwtSecret(config);
    await this.ensureSharedSigningKeys(config);
    await this.ensureOidcSigningKeys();
    // this module's own verifier (jwt mode middleware, validateAccessToken) follows the
    // applied config: other modules get it through the config bus
    AccessTokenVerifier.getInstance(this.grpcSdk).applyConfig(
      ConfigController.getInstance().config,
    );
    if (config.redirectUris.allowAny && process.env.NODE_ENV === 'production') {
      ConduitGrpcSdk.Logger.warn(
        `Config option redirectUris.allowAny shouldn't be used in production!`,
      );
    }
    if (!config.active) {
      this.stopTokenCleanup();
      this.destroyMonitors();
      this.updateHealth(HealthCheckStatus.NOT_SERVING);
    } else {
      const shouldSendVerificationEmail = config.local.verification.send_email;
      if (shouldSendVerificationEmail && !this.grpcSdk.isAvailable('email')) {
        await this.grpcSdk.refreshModules(true);
      }
      this.adminRouter = new AdminHandlers(
        this.grpcServer,
        this.grpcSdk,
        () => this.refreshAppRoutes(),
        {
          getConfig: () => ConfigController.getInstance().config,
          readPersisted: async () => {
            const read = await this.readPersistedAuthenticationConfig();
            return read.ok ? read.config : null;
          },
          persist: next => this.persistConfigOverride(next),
          syncConfig: next => {
            if (this.config) this.config.load(next);
            ConfigController.getInstance().config = next;
            // the rotating replica verifies its own new kid right away
            AccessTokenVerifier.getInstance(this.grpcSdk).applyConfig(next);
          },
          publish: json =>
            this.grpcSdk.bus?.publish('authentication:config:update', json),
          withLock: (resource, ttl, fn) => {
            if (!this.grpcSdk.state) throw new Error('State manager is not initialized');
            return this.grpcSdk.state.withLock(resource, ttl, fn);
          },
          ensureOidcSigningKeys: () => this.ensureOidcSigningKeys(true),
          getHostUrl: async () => (await this.grpcSdk.config.get('router'))?.hostUrl,
        },
      );
      this.refreshAppRoutes();
      this.initMonitors();
      this.startTokenCleanup();
      this.updateHealth(HealthCheckStatus.SERVING);
      if (shouldSendVerificationEmail) {
        if (!this.grpcSdk.isAvailable('email')) {
          ConduitGrpcSdk.Logger.warn(
            'Failed to enable email verification for local authentication strategy. Email module not serving.',
          );
        }
      }
    }
  }

  private async readPersistedAuthenticationConfig(): Promise<
    PersistedConfigRead<Config>
  > {
    try {
      const persisted = await this.grpcSdk.config.get('authentication');
      return { ok: true, config: persisted };
    } catch (error) {
      if (isConfigMissingError(error)) {
        return { ok: true, config: null };
      }
      return { ok: false };
    }
  }

  /**
   * Replicas must share one jwtSecret. Startup adopts persist or mints
   * once under lock. Later setConfig/bus updates keep the applied secret.
   * A failed read must not persist.
   */
  private async ensureSharedAccessTokenJwtSecret(config: Config) {
    await reconcileSharedAccessTokenJwtSecret(config, {
      configInitialized: this.configInitialized,
      readPersisted: () => this.readPersistedAuthenticationConfig(),
      syncConfig: next => {
        if (this.config) {
          this.config.load(next);
        }
        ConfigController.getInstance().config = next;
      },
      persistOverride: next => this.persistConfigOverride(next),
      withLock: (resource, ttl, fn) => {
        if (!this.grpcSdk.state) {
          throw new Error('State manager is not initialized');
        }
        return this.grpcSdk.state.withLock(resource, ttl, fn);
      },
    });
  }

  private async persistConfigOverride(next: Config) {
    if (!this.config) {
      throw new Error('Authentication config schema is not initialized');
    }
    await this.grpcSdk.config.configure(
      next,
      convictConfigParser(this.config.getSchema()),
      true,
    );
  }

  /**
   * jwt mode: replicas must share one Ed25519 keypair (same adopt / mint-under-lock /
   * verify pattern as the jwtSecret). A no-op in session mode.
   */
  private async ensureSharedSigningKeys(config: Config) {
    await reconcileSharedSigningKeys(config, {
      configInitialized: this.configInitialized,
      readPersisted: () => this.readPersistedAuthenticationConfig(),
      syncConfig: next => {
        if (this.config) {
          this.config.load(next);
        }
        ConfigController.getInstance().config = next;
      },
      persistOverride: next => this.persistConfigOverride(next),
      withLock: (resource, ttl, fn) => {
        if (!this.grpcSdk.state) {
          throw new Error('State manager is not initialized');
        }
        return this.grpcSdk.state.withLock(resource, ttl, fn);
      },
    });
  }

  /**
   * The OIDC (RS256) keyset exists while the global server or any realm's server is
   * enabled: same adopt / mint-under-lock / verify pattern as the access token keys.
   * `runtime` is the path of a realm that was just enabled (always checks the persisted
   * block and publishes a minted one).
   */
  private async ensureOidcSigningKeys(runtime = false) {
    await reconcileOidcSigningKeys(
      ConfigController.getInstance().config,
      {
        configInitialized: this.configInitialized,
        keysRequired: async () =>
          oidcKeysRequired(
            ConfigController.getInstance().config.oauthServer,
            await this.anyRealmOAuthServerEnabled(),
          ),
        readPersisted: () => this.readPersistedAuthenticationConfig(),
        syncConfig: next => {
          if (this.config) this.config.load(next);
          ConfigController.getInstance().config = next;
        },
        persistOverride: next => this.persistConfigOverride(next),
        withLock: (resource, ttl, fn) => {
          if (!this.grpcSdk.state) throw new Error('State manager is not initialized');
          return this.grpcSdk.state.withLock(resource, ttl, fn);
        },
        publish: json => this.grpcSdk.bus?.publish('authentication:config:update', json),
      },
      runtime,
    );
  }

  private async anyRealmOAuthServerEnabled(): Promise<boolean> {
    if (!realmsEnabled()) return false;
    const query: Indexable = { 'oauthServer.enabled': true };
    return (await models.RealmSettings.getInstance().countDocuments(query)) > 0;
  }

  /**
   * Realm settings live in the database. Every realm write publishes this event (the bus
   * skips the publisher, which refreshes itself): replicas clear their realm cache and
   * re-register routes, since a realm may now enable or disable a provider.
   */
  private subscribeToRealmUpdates() {
    if (this.realmBusSubscribed || !this.grpcSdk.bus) return;
    this.realmBusSubscribed = true;
    this.grpcSdk.bus.subscribe(REALM_UPDATE_EVENT, () => {
      invalidateRealmCache();
      if (ConfigController.getInstance().config?.active) this.refreshAppRoutes();
    });
    // connections are global: replicas drop their cached copies and re-count the routes
    this.grpcSdk.bus.subscribe(CONNECTION_UPDATE_EVENT, () => {
      invalidateConnectionCache();
      if (ConfigController.getInstance().config?.active) this.refreshAppRoutes();
    });
  }

  /** Nothing can be owned by or granted to a user before the resource is defined. */
  private defineUserResource() {
    let failed = false;
    this.grpcSdk.oncePeerUp(
      'authorization',
      async () => {
        await this.grpcSdk.authorization!.defineResource(UserAuthz).catch(err => {
          failed = true;
          throw err;
        });
        // the routes of teams need a definition as well, which may have failed with this one
        if (failed && ConfigController.getInstance().config?.active) {
          this.refreshAppRoutes();
        }
      },
      { retry: true },
    );
  }

  initMonitors() {
    if (this.monitorsActive) return;
    this.monitorsActive = true;
    this.registerDeclaredPeerWatches();
  }

  destroyMonitors() {
    if (!this.monitorsActive) return;
    this.monitorsActive = false;
    this.disposeDeclaredPeerWatches();
  }

  protected override onDeclaredPeerConnectionUpdate(
    moduleName: string,
    serving: boolean,
  ): void {
    if (moduleName === 'router' && serving) {
      if (!this.userRouter) {
        this.userRouter = new AuthenticationRoutes(this.grpcServer, this.grpcSdk);
      }
      this.scheduleAppRouteRefresh();
      return;
    }
    if (!serving) return;
    // admin routes that depend on a peer (teams, password-reset email) are added once
    // it is up
    if (moduleName === 'authorization' || moduleName === 'email') {
      this.refreshAppRoutes();
      this.adminRouter?.registerAdminRoutes();
      return;
    }
    this.refreshAppRoutes();
  }
  async initializeMetrics() {
    AuthUtils.initMetricsRedis(this.grpcSdk);
    await AuthUtils.reconcileLoggedInUsersMetric();
  }

  // produces login credentials for a user without them having to login
  async userLogin(
    call: GrpcRequest<UserLoginRequest>,
    callback: GrpcCallback<UserLoginResponse>,
  ) {
    const { userId, clientId, realm } = call.request;
    const user = await models.User.getInstance(this.database).findOne({ _id: userId });
    if (!user) {
      return callback(grpcCallbackError(errors.USER_NOT_FOUND));
    }
    if (!user.active) {
      return callback(grpcCallbackError(authErrors.USER_BLOCKED));
    }
    const config = ConfigController.getInstance().config;

    try {
      // internal trusted path: the session lives in the requested realm, defaulting to
      // the user's own home realm (token issuance still checks the user's access)
      const realmCtx = await resolveRealmFromSlug(realm);
      const tokens = await TokenProvider.getInstance().provideUserTokensInternal({
        user,
        clientId,
        config,
        realm: realmCtx
          ? String(realmCtx.team._id)
          : user.homeRealm
            ? String(user.homeRealm)
            : null,
      });

      return callback(null, {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken ?? undefined,
      });
    } catch (e) {
      return callback(grpcCallbackError(e, errors.AUTH_OPERATION_FAILED));
    }
  }

  async userCreate(
    call: GrpcRequest<UserCreateRequest>,
    callback: GrpcCallback<UserCreateResponse>,
  ) {
    const email = call.request.email.toLowerCase();
    const verify = call.request.verify;
    let password = call.request.password;
    let userData: Indexable = {};

    const verificationConfig = ConfigController.getInstance().config.local.verification;
    if (verify && !(verificationConfig.required && verificationConfig.send_email)) {
      return callback(grpcCallbackError(errors.VERIFICATION_DISABLED));
    }
    // code mode stores the code in the state store: refuse before creating the user
    if (verify && verificationConfig.method === 'code' && !this.grpcSdk.state) {
      return callback(grpcCallbackError(errors.VERIFICATION_UNAVAILABLE));
    }
    if (isNil(password) || password.length === 0) {
      password = AuthUtils.randomToken(8);
    }

    try {
      if (call.request.userData) {
        try {
          userData = JSON.parse(call.request.userData);
        } catch {
          throw new ModuleError({
            ...errors.USER_DATA_INVALID,
            message: 'userData must be valid JSON',
          });
        }
        // modules may set protected fields such as `role`; base fields stay off limits
        AuthUtils.checkModuleUserData(userData);
      }
      const realmCtx = await resolveRealmFromSlug(call.request.realm);
      let user = await models.User.getInstance().findOne(
        uniqueIdentifierQuery({ email }, realmIdOf(realmCtx)),
      );
      // a linked guest of the realm holding the address is a principal there too
      const guestHolder = await realmPrincipalClash(realmIdOf(realmCtx), [
        identifierQuery('email', email),
      ]);
      if (user || guestHolder) {
        // shared mode: the address belongs to an account of another realm, which may be
        // connected to this realm instead (the error carries the conduit code)
        if (user && (await accountLinkOffered(realmCtx, user))) {
          throw new ModuleError(errors.ACCOUNT_LINK_AVAILABLE);
        }
        return callback(grpcCallbackError(errors.USER_EXISTS));
      }
      AuthUtils.assertValidEmail(email);
      const hashedPassword = await AuthUtils.hashPassword(password);
      const anonymousUserId = call.request.anonymousId;
      if (!anonymousUserId) {
        user = await models.User.getInstance().create({
          email,
          hashedPassword,
          isVerified: !verify,
          ...userData,
          ...homeRealmFields(realmCtx),
        });
        if (realmCtx) {
          // a realm user is never left without its membership
          const createdUser = user;
          await rollbackUserOnFailure(this.grpcSdk, createdUser, () =>
            grantHomeMembership(this.grpcSdk, createdUser, realmCtx),
          );
        }
      } else {
        const config = ConfigController.getInstance().config;
        if (!config.anonymousUsers.enabled) {
          return callback(grpcCallbackError(errors.ANONYMOUS_USERS_DISABLED));
        }
        if (realmCtx) {
          // the anonymous user keeps its home realm on conversion
          const anonymousUser = await models.User.getInstance().findOne({
            _id: anonymousUserId,
            isAnonymous: true,
          });
          if (anonymousUser) assertAnonymousUserInRealm(anonymousUser, realmCtx);
        }
        user = await models.User.getInstance().findByIdAndUpdate(anonymousUserId, {
          email,
          hashedPassword,
          isAnonymous: false,
          isVerified: !verify,
          ...userData,
        });
        if (!user) {
          return callback(grpcCallbackError(errors.ANONYMOUS_USER_NOT_FOUND));
        }
      }
      const sendEmail =
        ConfigController.getInstance().config.local.verification.send_email;
      const emailAvailable = this.grpcSdk.isAvailable('email');
      // the user exists either way: a failed send is reported in the result, not as an
      // error, so the caller keeps the password and can resend
      let verificationEmailSent: boolean | undefined;
      if (verify && sendEmail && emailAvailable) {
        verificationEmailSent = await sendEmailVerification(
          this.grpcSdk,
          this.grpcSdk.emailProvider!,
          user,
        ).then(
          () => true,
          e => {
            ConduitGrpcSdk.Logger.error(
              `Verification email not sent: ${parseErrorPayload(e).message}`,
            );
            return false;
          },
        );
      } else if (verify) {
        verificationEmailSent = false;
        ConduitGrpcSdk.Logger.error(
          'Failed to send verification email.' + ' Email service not online!',
        );
      }
      if (!anonymousUserId && !realmCtx) {
        await TeamsHandler.getInstance()
          .addUserToDefault(user)
          .catch(err => {
            ConduitGrpcSdk.Logger.error(err);
          });
      }
      return callback(null, { password, verificationEmailSent });
    } catch (e) {
      return callback(grpcCallbackError(e, errors.AUTH_OPERATION_FAILED));
    }
  }

  async userCreateByUsername(
    call: GrpcRequest<UserCreateByUsernameRequest>,
    callback: GrpcCallback<UserCreateResponse>,
  ) {
    const username = call.request.username.toLowerCase();
    let password = call.request.password;

    if (isNil(password) || password.length === 0) {
      password = AuthUtils.randomToken(8);
    }
    let realmCtx;
    try {
      realmCtx = await resolveRealmFromSlug(call.request.realm);
    } catch (e) {
      return callback(grpcCallbackError(e, errors.AUTH_OPERATION_FAILED));
    }
    try {
      let user = await models.User.getInstance().findOne(
        uniqueIdentifierQuery({ username }, realmIdOf(realmCtx)),
      );
      const guestHolder = await realmPrincipalClash(realmIdOf(realmCtx), [
        identifierQuery('username', username),
      ]);
      if (user || guestHolder) {
        return callback(grpcCallbackError(errors.USER_EXISTS));
      }
      const hashedPassword = await AuthUtils.hashPassword(password);
      const anonymousUserId = call.request.anonymousId;
      if (!anonymousUserId) {
        user = await models.User.getInstance().create({
          username,
          hashedPassword,
          isVerified: true,
          ...homeRealmFields(realmCtx),
        });
        if (realmCtx) {
          // a realm user is never left without its membership
          const createdUser = user;
          await rollbackUserOnFailure(this.grpcSdk, createdUser, () =>
            grantHomeMembership(this.grpcSdk, createdUser, realmCtx),
          );
        } else {
          await TeamsHandler.getInstance()
            .addUserToDefault(user)
            .catch(err => {
              ConduitGrpcSdk.Logger.error(err);
            });
        }
      } else {
        const config = ConfigController.getInstance().config;
        if (!config.anonymousUsers.enabled) {
          return callback(grpcCallbackError(errors.ANONYMOUS_USERS_DISABLED));
        }
        if (realmCtx) {
          // the anonymous user keeps its home realm on conversion
          const anonymousUser = await models.User.getInstance().findOne({
            _id: anonymousUserId,
            isAnonymous: true,
          });
          if (anonymousUser) assertAnonymousUserInRealm(anonymousUser, realmCtx);
        }
        user = await models.User.getInstance().findByIdAndUpdate(anonymousUserId, {
          username,
          hashedPassword,
          isAnonymous: false,
          isVerified: true,
        });
        if (!user) {
          return callback(grpcCallbackError(errors.ANONYMOUS_USER_NOT_FOUND));
        }
      }
      return callback(null, { password });
    } catch (e) {
      return callback(grpcCallbackError(e, errors.AUTH_OPERATION_FAILED));
    }
  }

  async anonymousUserCreate(
    call: GrpcRequest<AnonymousUserCreateRequest>,
    callback: GrpcCallback<UserLoginResponse>,
  ) {
    const config = ConfigController.getInstance().config;
    if (!config.anonymousUsers.enabled) {
      return callback(grpcCallbackError(errors.ANONYMOUS_USERS_DISABLED));
    }
    const { clientId } = call.request;
    let realmCtx;
    try {
      realmCtx = await resolveRealmFromSlug(call.request.realm);
    } catch (e) {
      return callback(grpcCallbackError(e, errors.AUTH_OPERATION_FAILED));
    }
    const email = `${uuid()}@anonymous.com`;
    try {
      // refused by the realm policies (2FA, verified email, client pinning): fail before
      // a user is created
      assertAnonymousRealmAllowed(realmCtx, clientId);
      const anonymousUser = await User.getInstance().create({
        email,
        isAnonymous: true,
        isVerified: false,
        ...homeRealmFields(realmCtx),
      });
      // any failure from here on must not leave the new anonymous user behind
      const tokens = await rollbackUserOnFailure(
        this.grpcSdk,
        anonymousUser,
        async () => {
          if (realmCtx) {
            await grantHomeMembership(this.grpcSdk, anonymousUser, realmCtx);
          } else {
            await TeamsHandler.getInstance()
              .addUserToDefault(anonymousUser)
              .catch(err => {
                ConduitGrpcSdk.Logger.error(err);
              });
          }
          return TokenProvider.getInstance().provideUserTokensInternal({
            user: anonymousUser,
            clientId: clientId,
            config,
            isRefresh: false,
            realm: realmCtx ? String(realmCtx.team._id) : null,
          });
        },
      );

      return callback(null, {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken ?? undefined,
      });
    } catch (e) {
      return callback(grpcCallbackError(e, errors.AUTH_OPERATION_FAILED));
    }
  }

  // produces login credentials for a user without them having to login
  async userDelete(
    call: GrpcRequest<UserDeleteRequest>,
    callback: GrpcCallback<UserDeleteResponse>,
  ) {
    const { userId } = call.request;
    try {
      // before the user goes, so that a failure leaves a user who can be deleted again
      await deleteUserRelations(this.grpcSdk, userId);
      // no membership row or session may outlive its user
      await this.database.withOptionalTransaction(async db => {
        await models.User.getInstance().deleteOne({ _id: userId }, { transaction: db });
        await deleteUserRealmMemberships(userId, db);
        await deleteUserExternalIdentities(userId, db);
      });
      await deleteSessionTokens({ user: userId }, 'user deleted');
      await deleteUserOAuthData(userId);
      await invalidateTeamClaims([userId]);
      return callback(null, {
        message: 'ok',
      });
    } catch (e) {
      return callback(grpcCallbackError(e, errors.AUTH_OPERATION_FAILED));
    }
  }

  // gRPC Service
  async changePass(
    call: GrpcRequest<UserChangePass>,
    callback: GrpcCallback<UserCreateResponse>,
  ) {
    const email = call.request.email.toLowerCase();
    let password = call.request.password;
    if (isNil(password) || password.length === 0) {
      password = AuthUtils.randomToken(8);
    }
    try {
      // a realm scopes the lookup to that realm's accounts; `realm: 'global'` scopes it to the
      // accounts without a home realm. Without a realm, shared mode looks the (unique) email
      // up as before; isolated mode refuses an email held by several accounts, since the
      // password would otherwise go to an arbitrary one
      const globalScope = isGlobalRealmScope(call.request.realm);
      const realmCtx = globalScope
        ? null
        : await resolveRealmFromSlug(call.request.realm);
      let user: User | null;
      if (globalScope || realmCtx) {
        user = await models.User.getInstance().findOne(
          scopedUserQuery({ email }, realmCtx),
        );
      } else if (identityMode() === 'isolated') {
        const holders = await models.User.getInstance().findMany({ email }, { limit: 2 });
        if (holders.length > 1) {
          return callback(grpcCallbackError(errors.IDENTIFIER_HELD_BY_MULTIPLE_ACCOUNTS));
        }
        user = holders[0] ?? null;
      } else {
        user = await models.User.getInstance().findOne({ email });
      }
      if (!user) {
        return callback(grpcCallbackError(errors.USER_NOT_FOUND));
      }

      const hashedPassword = await AuthUtils.hashPassword(password);
      await models.User.getInstance().findByIdAndUpdate(user._id, {
        hashedPassword,
      });
      await revokeUserGrants(String(user._id));

      return callback(null, { password });
    } catch (e) {
      return callback(grpcCallbackError(e, errors.AUTH_OPERATION_FAILED));
    }
  }

  async changeEmail(
    call: GrpcRequest<UserChangeEmail>,
    callback: GrpcCallback<UserChangeEmailResponse>,
  ) {
    const { userId } = call.request;
    const newEmail = call.request.newEmail.trim().toLowerCase();
    try {
      if (newEmail.length === 0) {
        return callback(grpcCallbackError(errors.USER_EMAIL_INVALID));
      }
      const user = await models.User.getInstance().findOne({ _id: userId });
      if (!user) {
        return callback(grpcCallbackError(errors.USER_NOT_FOUND));
      }

      await models.User.getInstance().findByIdAndUpdate(user._id, {
        email: newEmail,
        isVerified: true,
      });

      return callback(null, { message: 'ok' });
    } catch (e) {
      return callback(grpcCallbackError(e, errors.AUTH_OPERATION_FAILED));
    }
  }

  async getTeam(call: GrpcRequest<GetTeamRequest>, callback: GrpcCallback<GrpcTeam>) {
    const request = createParsedRouterRequest(call.request);
    try {
      const team = (await new TeamsAdmin(this.grpcSdk).getTeam(request)) as
        models.Team | undefined;
      if (!team) {
        return callback(grpcCallbackError(errors.TEAM_NOT_FOUND));
      }
      return callback(null, toGrpcTeam(team));
    } catch (e) {
      return callback(grpcCallbackError(e, errors.TEAM_OPERATION_FAILED));
    }
  }

  async createTeam(
    call: GrpcRequest<CreateTeamRequest>,
    callback: GrpcCallback<GrpcTeam>,
  ) {
    const request = createParsedRouterRequest(call.request);
    try {
      const team = (await new TeamsAdmin(this.grpcSdk).createTeam(
        request,
      )) as models.Team;
      return callback(null, toGrpcTeam(team));
    } catch (e) {
      return callback(grpcCallbackError(e, errors.TEAM_OPERATION_FAILED));
    }
  }

  async teamDelete(
    call: GrpcRequest<TeamDeleteRequest>,
    callback: GrpcCallback<TeamDeleteResponse>,
  ) {
    const request = createParsedRouterRequest(call.request);
    try {
      const result = await new TeamsAdmin(this.grpcSdk).deleteTeam(request);
      return callback(null, { message: result as string });
    } catch (e) {
      return callback(grpcCallbackError(e, errors.TEAM_OPERATION_FAILED));
    }
  }

  async addTeamMembers(
    call: GrpcRequest<ModifyTeamMembersRequest>,
    callback: GrpcCallback<Empty>,
  ) {
    const teamId = call.request.teamId;
    if (isEmpty(teamId)) {
      return callback(grpcCallbackError(errors.TEAM_ID_INVALID));
    }
    const urlParams = { teamId };
    const bodyParams = { members: call.request.memberIds };
    const request = createParsedRouterRequest(
      { ...urlParams, ...bodyParams },
      urlParams,
      undefined,
      bodyParams,
    );
    try {
      await new TeamsAdmin(this.grpcSdk).addTeamMembers(request);
      return callback(null, {});
    } catch (e) {
      return callback(grpcCallbackError(e, errors.TEAM_OPERATION_FAILED));
    }
  }

  async removeTeamMembers(
    call: GrpcRequest<ModifyTeamMembersRequest>,
    callback: GrpcCallback<Empty>,
  ) {
    const teamId = call.request.teamId;
    if (isEmpty(teamId)) {
      return callback(grpcCallbackError(errors.TEAM_ID_INVALID));
    }
    const urlParams = { teamId };
    const bodyParams = { members: call.request.memberIds };
    const request = createParsedRouterRequest(
      { ...urlParams, ...bodyParams },
      urlParams,
      undefined,
      bodyParams,
    );
    try {
      await new TeamsAdmin(this.grpcSdk).removeTeamMembers(request);
      return callback(null, {});
    } catch (e) {
      return callback(grpcCallbackError(e, errors.TEAM_OPERATION_FAILED));
    }
  }

  async validateAccessToken(
    call: GrpcRequest<ValidateAccessTokenRequest>,
    callback: GrpcCallback<ValidateAccessTokenResponse>,
  ) {
    const accessToken = call.request.accessToken;
    const path = call.request.path ?? '';
    let userId: string | undefined = undefined;
    let realmId: string | null = null;
    let homeRealmId: string | null = null;
    const accessStatus = await handleAuthentication(
      {},
      { authorization: `Bearer ${accessToken}` },
      {},
      path,
    )
      .then(r => {
        const user = r.user as models.User;
        userId = user._id;
        realmId = r.realm ?? null;
        homeRealmId = user.homeRealm ? String(user.homeRealm) : null;
        return ValidateAccessTokenResponse_Status.AUTHENTICATED;
      })
      .catch(err => {
        if (err.code === status.UNAVAILABLE) {
          ConduitGrpcSdk.Logger.warn(
            `Access token validation could not check revocation: ${parseErrorPayload(err).message}`,
          );
        }
        switch (err.code as status) {
          case status.PERMISSION_DENIED:
            return ValidateAccessTokenResponse_Status.USER_BLOCKED;
          case status.UNAUTHENTICATED:
            if (hasConduitCode(err, authErrors.TWO_FA_REQUIRED)) {
              return ValidateAccessTokenResponse_Status.REQUIRES_2FA;
            }
          // intentional fall through
          default:
            return ValidateAccessTokenResponse_Status.UNAUTHENTICATED;
        }
      });
    // realm and home realm are exposed as slugs (absent for global sessions and users)
    // (a failed lookup must not turn an authenticated answer into an error)
    let realm: string | undefined;
    let homeRealm: string | undefined;
    if (
      accessStatus === ValidateAccessTokenResponse_Status.AUTHENTICATED &&
      realmsEnabled()
    ) {
      try {
        [realm, homeRealm] = await Promise.all([
          getRealmSlugById(realmId),
          getRealmSlugById(homeRealmId),
        ]);
      } catch (e) {
        ConduitGrpcSdk.Logger.warn(
          `Failed to resolve realm slugs for access token validation: ${parseErrorPayload(e).message}`,
        );
        realm = undefined;
        homeRealm = undefined;
      }
    }
    return callback(null, { status: accessStatus, userId, realm, homeRealm });
  }

  /**
   * The user document as JSON (never hashedPassword or another select:false field),
   * read through the user cache. NOT_FOUND for an unknown id. Called by other modules
   * (and by module-tools hydration) in jwt mode, where the router only knows the user id.
   */
  async getUser(
    call: GrpcRequest<GetUserRequest>,
    callback: GrpcCallback<GetUserResponse>,
  ) {
    return getUserHandler(call, callback);
  }

  async userModifyStatus(
    call: GrpcRequest<UserModifyStatusRequest>,
    callback: GrpcCallback<UserModifyStatusResponse>,
  ) {
    const { id, active } = call.request as { id: string; active: boolean };
    try {
      const user = await User.getInstance().findOne({ _id: id });
      if (!user) {
        return callback(grpcCallbackError(errors.USER_NOT_FOUND));
      }
      if (user.active && active) {
        return callback(grpcCallbackError(errors.USER_ALREADY_ACTIVE));
      }
      if (!user.active && !active) {
        return callback(grpcCallbackError(errors.USER_ALREADY_BLOCKED));
      }
      await User.getInstance().findByIdAndUpdate(user._id, { active });
    } catch (e) {
      return callback(grpcCallbackError(e, errors.AUTH_OPERATION_FAILED));
    }
    callback(null, { message: 'ok' });
    if (!active) {
      try {
        await TokenProvider.getInstance().deleteUserTokens({
          user: id,
        });
        TokenProvider.getInstance().trackLoggedOutUserMetric(id);
        await revokeUserGrants(id);
      } catch (e) {
        ConduitGrpcSdk.Logger.error(
          `Failed to delete tokens of blocked user ${id}: ${parseErrorPayload(e).message}`,
        );
      }
    }
  }

  async invitationDelete(
    call: GrpcRequest<InvitationDeleteRequest>,
    callback: GrpcCallback<InvitationDeleteResponse>,
  ) {
    const { email, teamId } = call.request;

    try {
      if (!email || !teamId) {
        return callback(grpcCallbackError(errors.TEAM_INVITE_NOT_FOUND));
      }
      const deletedToken = await Token.getInstance().deleteOne({
        'data.teamId': teamId,
        'data.email': email,
      } as Query<Token>);

      if (deletedToken.deletedCount === 0) {
        return callback(grpcCallbackError(errors.TEAM_INVITE_NOT_FOUND));
      }

      return callback(null, {
        message: 'Invitation deleted successfully',
      });
    } catch (e) {
      return callback(grpcCallbackError(e, errors.TEAM_OPERATION_FAILED));
    }
  }

  async inviteUserToTeam(
    call: GrpcRequest<InviteUserToTeamRequest>,
    callback: GrpcCallback<InviteUserToTeamResponse>,
  ) {
    const { teamId, email, role, redirectUri, inviterUserId, userData } = call.request;
    if (isEmpty(teamId) || isEmpty(email) || isEmpty(role) || isEmpty(inviterUserId)) {
      return callback(
        grpcCallbackError({
          ...errors.REQUEST_INVALID,
          message: 'teamId, email, role and inviterUserId are required',
        }),
      );
    }

    try {
      const inviter = await User.getInstance().findOne({ _id: inviterUserId });
      if (!inviter) {
        return callback(grpcCallbackError(errors.USER_NOT_FOUND));
      }

      let parsedUserData: Indexable | undefined = undefined;
      if (!isNil(userData) && userData !== '') {
        try {
          parsedUserData = JSON.parse(userData);
        } catch (e) {
          return callback(
            grpcCallbackError({
              ...errors.USER_DATA_INVALID,
              message: 'userData must be valid JSON',
            }),
          );
        }
      }

      const request = createParsedRouterRequest(
        { teamId, email, role, redirectUri, userData: parsedUserData },
        { teamId },
        undefined,
        { email, role, redirectUri, userData: parsedUserData },
        undefined,
        undefined,
        { user: inviter },
      );

      const invitationToken = (await TeamsHandler.getInstance(this.grpcSdk).userInvite(
        request,
      )) as string;
      return callback(null, { invitationToken });
    } catch (e) {
      return callback(grpcCallbackError(e, errors.TEAM_OPERATION_FAILED));
    }
  }

  async updateTeam(
    call: GrpcRequest<UpdateTeamRequest>,
    callback: GrpcCallback<GrpcTeam>,
  ) {
    const { teamId, name, newParentTeamId } = call.request;

    try {
      if (!name && !newParentTeamId) {
        return callback(
          grpcCallbackError({
            ...errors.REQUEST_INVALID,
            message: 'At least one of name or newParentTeamId must be provided',
          }),
        );
      }

      const team = await models.Team.getInstance().findOne({ _id: teamId });
      if (!team) {
        return callback(grpcCallbackError(errors.TEAM_NOT_FOUND));
      }

      const updateFields: { name?: string; parentTeam?: string } = {
        ...(name && { name }),
      };

      // An empty newParentTeamId means "parent unchanged" in this RPC (a team cannot be
      // moved to the top level through it), so only a real re-parent touches realms.
      let realmMove: TeamRealmMove = { oldRealmId: null, movedUserIds: [] };
      if (newParentTeamId) {
        const moved = await this.reparentTeam(teamId, team.parentTeam, newParentTeamId);
        if (!moved) {
          return callback(grpcCallbackError(errors.PARENT_TEAM_NOT_FOUND));
        }
        realmMove = moved;
        updateFields.parentTeam = newParentTeamId;
      }

      const updatedTeam = await models.Team.getInstance().findByIdAndUpdate(
        teamId,
        updateFields,
      );

      if (!updatedTeam) {
        return callback(grpcCallbackError(errors.TEAM_OPERATION_FAILED));
      }

      await this.revokeGuestsIfRealmLeft(teamId, realmMove);

      if (name) {
        ConduitGrpcSdk.Logger.info(`Team ${teamId} name updated to ${name}`);
      }

      return callback(null, toGrpcTeam(updatedTeam));
    } catch (e) {
      return callback(grpcCallbackError(e, errors.TEAM_OPERATION_FAILED));
    }
  }

  /** Moves a team under `newParentTeamId`. Null when the new parent does not exist. */
  private async reparentTeam(
    teamId: string,
    oldParentTeamId: string | undefined,
    newParentTeamId: string,
  ): Promise<TeamRealmMove | null> {
    const realmMove = await this.prepareTeamRealmMove(teamId, newParentTeamId);
    const newParentTeam = await models.Team.getInstance().findOne({
      _id: newParentTeamId,
    });
    if (!newParentTeam) return null;
    await this.switchParentTeam(teamId, oldParentTeamId, newParentTeamId);
    return realmMove;
  }

  /**
   * Realm checks before a team moves under `newParentTeamId`. Returns the realm the team
   * is in and, collected before the move, the users of its subtree: guests whose only
   * relations in the old realm were on this subtree lose their guest membership afterwards.
   */
  private async prepareTeamRealmMove(
    teamId: string,
    newParentTeamId: string,
  ): Promise<TeamRealmMove> {
    if (!realmsEnabled()) return { oldRealmId: null, movedUserIds: [] };
    // a realm stays top-level and never contains or sits inside another realm
    await assertNoNestedRealm(teamId, newParentTeamId);
    const oldRealm = await resolveTeamRealm(teamId);
    if (!oldRealm) return { oldRealmId: null, movedUserIds: [] };
    const movedUserIds = await collectTeamUserIds(
      this.grpcSdk,
      await collectTeamSubtreeIds(teamId),
    );
    return { oldRealmId: String(oldRealm._id), movedUserIds };
  }

  private async switchParentTeam(
    teamId: string,
    oldParentTeamId: string | undefined,
    newParentTeamId: string,
  ) {
    const authorization = this.grpcSdk.authorization;
    if (!authorization) {
      throw new ModuleError(errors.AUTHORIZATION_UNAVAILABLE);
    }
    if (oldParentTeamId) {
      try {
        await authorization.deleteRelation({
          subject: 'Team:' + oldParentTeamId,
          relation: 'owner',
          resource: 'Team:' + teamId,
        });
      } catch (e) {
        // The old parent would keep its access: once the team has its new parent, no other
        // call removes that. A new attempt does not find what an earlier one removed.
        if (!hasConduitCode(e, 'RELATION_NOT_FOUND')) throw e;
      }
    }

    await authorization.createRelation({
      subject: 'Team:' + newParentTeamId,
      relation: 'owner',
      resource: 'Team:' + teamId,
    });

    ConduitGrpcSdk.Logger.info(
      `Team ${teamId} parent switched from ${
        oldParentTeamId ?? 'none'
      } to ${newParentTeamId}`,
    );
  }

  private async revokeGuestsIfRealmLeft(
    teamId: string,
    { oldRealmId, movedUserIds }: TeamRealmMove,
  ) {
    if (!oldRealmId) return;
    const newRealm = await resolveTeamRealm(teamId);
    if (!newRealm || String(newRealm._id) !== oldRealmId) {
      // the team left its realm: same cleanup as when a sub-team is deleted
      await revokeOrphanedGuests(this.grpcSdk, oldRealmId, movedUserIds);
    }
  }

  private realmsAdmin() {
    return new RealmsAdmin(this.grpcSdk, () => this.refreshAppRoutes());
  }

  async setTeamRealm(
    call: GrpcRequest<SetTeamRealmRequest>,
    callback: GrpcCallback<RealmResponse>,
  ) {
    try {
      const params = buildSetRealmParams(call.request);
      const teamId = params.teamId as string;
      const team = await models.Team.getInstance().findOne({ _id: teamId });
      if (!team) {
        return callback(grpcCallbackError(errors.TEAM_NOT_FOUND));
      }
      const request = createParsedRouterRequest(params, { teamId }, undefined, params);
      const admin = this.realmsAdmin();
      // an existing realm is updated, anything else is promoted
      const realm = team.realm?.enabled
        ? await admin.updateRealm(request)
        : await admin.promote(request);
      return callback(
        null,
        toRealmResponse(realm as Parameters<typeof toRealmResponse>[0]),
      );
    } catch (e) {
      return callback(grpcCallbackError(e, errors.REALM_OPERATION_FAILED));
    }
  }

  async getRealmSettings(
    call: GrpcRequest<GetRealmSettingsRequest>,
    callback: GrpcCallback<RealmResponse>,
  ) {
    try {
      const teamId = assertTeamId(call.request.teamId);
      const request = createParsedRouterRequest({ teamId }, { teamId });
      const realm = await this.realmsAdmin().getRealm(request);
      return callback(
        null,
        toRealmResponse(realm as Parameters<typeof toRealmResponse>[0]),
      );
    } catch (e) {
      return callback(grpcCallbackError(e, errors.REALM_OPERATION_FAILED));
    }
  }

  async unsetTeamRealm(
    call: GrpcRequest<UnsetTeamRealmRequest>,
    callback: GrpcCallback<UnsetTeamRealmResponse>,
  ) {
    try {
      const teamId = assertTeamId(call.request.teamId);
      const force = call.request.force === true;
      const request = createParsedRouterRequest({ teamId, force }, { teamId }, { force });
      const result = (await this.realmsAdmin().demoteRealm(request)) as {
        message: string;
        blockedUsers: number;
      };
      return callback(null, {
        message: result.message,
        blockedUsers: result.blockedUsers,
      });
    } catch (e) {
      return callback(grpcCallbackError(e, errors.REALM_OPERATION_FAILED));
    }
  }

  async grantRealmMembership(
    call: GrpcRequest<RealmMembershipRequest>,
    callback: GrpcCallback<Empty>,
  ) {
    try {
      const teamId = assertTeamId(call.request.teamId);
      const userId = assertUserId(call.request.userId);
      const type = parseMembershipType(call.request.type);
      const force = call.request.force === true;
      const user = await models.User.getInstance().findOne({ _id: userId });
      if (!user) {
        return callback(grpcCallbackError(errors.USER_NOT_FOUND));
      }
      assertGrantMembershipAllowed({
        type,
        realmTeamId: teamId,
        userHomeRealm: user.homeRealm,
        force,
      });
      const admin = this.realmsAdmin();
      if (type === 'guest') {
        const params = { teamId, userIds: [userId] };
        await admin.addGuests(
          createParsedRouterRequest(params, { teamId }, undefined, { userIds: [userId] }),
        );
      } else {
        // a home membership is the user's home realm
        const params = { id: userId, realmTeamId: teamId, force };
        await admin.moveUserHomeRealm(
          createParsedRouterRequest(params, { id: userId }, undefined, {
            realmTeamId: teamId,
            force,
          }),
        );
      }
      return callback(null, {});
    } catch (e) {
      return callback(grpcCallbackError(e, errors.REALM_OPERATION_FAILED));
    }
  }

  async revokeRealmMembership(
    call: GrpcRequest<RealmMembershipRequest>,
    callback: GrpcCallback<Empty>,
  ) {
    try {
      const teamId = assertTeamId(call.request.teamId);
      const userId = assertUserId(call.request.userId);
      parseOptionalMembershipType(call.request.type);
      // guests only: removing a home user is refused (HOME_USER_REMOVAL)
      await this.realmsAdmin().removeGuest(
        createParsedRouterRequest({ teamId, userId }, { teamId, userId }),
      );
      return callback(null, {});
    } catch (e) {
      return callback(grpcCallbackError(e, errors.REALM_OPERATION_FAILED));
    }
  }

  private startTokenCleanup() {
    if (this.tokenCleanupInterval) return;
    const cleanup = async () => {
      try {
        const now = new Date();
        await models.AccessToken.getInstance().deleteMany({ expiresOn: { $lte: now } });
        // expired sessions: their registry entries ended with them (same ttl)
        await models.RefreshToken.getInstance().deleteMany({ expiresOn: { $lte: now } });
        await AuthUtils.cleanupExpiredUsers();
        await AuthUtils.reconcileLoggedInUsersMetric();
        await purgeExpiredLinkProofs();
        await models.Token.getInstance().deleteMany(expiredMagicLinksQuery(new Date()));
      } catch (e) {
        ConduitGrpcSdk.Logger.error(`Token cleanup failed: ${(e as Error).message}`);
      }
    };
    cleanup();
    this.tokenCleanupInterval = setInterval(cleanup, 5 * 60 * 1000);
  }

  private stopTokenCleanup() {
    if (this.tokenCleanupInterval) {
      clearInterval(this.tokenCleanupInterval);
      this.tokenCleanupInterval = null;
    }
  }

  protected registerSchemas() {
    const promises = Object.values(models).map(model => {
      const modelInstance = model.getInstance(this.database);
      //TODO: add support for multiple schemas types
      if (
        Object.keys((modelInstance as ConduitActiveSchema<typeof modelInstance>).fields)
          .length !== 0
      ) {
        // borrowed foreign model
        return this.database.createSchemaFromAdapter(modelInstance);
      }
    });
    return Promise.all(promises);
  }

  private refreshAppRoutes() {
    if (this.userRouter && !this.grpcSdk.isAvailable('router')) {
      return;
    }
    if (this.userRouter) {
      this.scheduleAppRouteRefresh();
      return;
    }
    if (!this.grpcSdk.isAvailable('router')) {
      return;
    }
    this.userRouter = new AuthenticationRoutes(this.grpcServer, this.grpcSdk);
    this.scheduleAppRouteRefresh();
  }

  private scheduleAppRouteRefresh() {
    if (this.refreshAppRoutesTimeout) {
      clearTimeout(this.refreshAppRoutesTimeout);
      this.refreshAppRoutesTimeout = null;
    }
    this.refreshAppRoutesTimeout = setTimeout(async () => {
      try {
        await this.userRouter.registerRoutes();
      } catch (err) {
        ConduitGrpcSdk.Logger.error(err as Error);
      }
      this.refreshAppRoutesTimeout = null;
    }, 800);
  }
}

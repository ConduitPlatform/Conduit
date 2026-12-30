import { isNaN } from 'lodash-es';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { status } from '@grpc/grpc-js';
import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  GrpcCallback,
  GrpcError,
  GrpcRequest,
  IConduitLogger,
  Indexable,
} from '@conduitplatform/grpc-sdk';
import {
  PatchRouteMiddlewaresRequest,
  RegisterAdminRouteRequest,
  RegisterAdminRouteRequest_PathDefinition,
  SocketPushRequest,
} from '../interfaces/index.js';
import { comparePasswords, hashPassword } from './utils/auth.js';
import {
  ensureInitialAdmin,
  rotateDefaultAdminPassword,
  INITIAL_ADMIN_USERNAME,
} from './utils/initialAdmin.js';
import AdminConfigRawSchema from './config/index.js';
import AppConfigSchema, { Config as ConfigSchema } from './config/index.js';
import * as middleware from './middleware/index.js';
import * as adminRoutes from './routes/index.js';
import * as configRoutes from './routes/index.js';
import * as models from '../models/index.js';
import { AdminMiddleware, AdminMiddlewareChain } from '../models/index.js';
import { getSwaggerMetadata } from './hermes/index.js';
import path from 'path';
import {
  ConduitMiddleware,
  ConduitRequest,
  ConduitRoute,
  ConduitRoutingController,
  ConduitSocket,
  grpcToConduitRoute,
  RouteT,
  setServedPaths,
  SocketPush,
} from '@conduitplatform/hermes';
import convict from 'convict';
import { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import { generateConfigDefaults } from './utils/config.js';
import { resolveProtoPath } from '../utils/index.js';
import metricsSchema from './metrics/index.js';
import cors from 'cors';
import {
  ConfigController,
  grpcCallbackError,
  GrpcServer,
  merge,
  ModuleError,
  parseBusJson,
} from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import { fileURLToPath } from 'node:url';
import { loadReadinessConfig } from '../health/config.js';
import { getReadinessMiddleware } from '../health/readinessMiddleware.js';
import { guardMiddleware } from '../utils/guardMiddleware.js';
import { createFailureLogThrottle } from '../utils/failureLogThrottle.js';
import { ReadinessService } from '../health/ReadinessService.js';
import type { CoreHealthProvider } from '../health/types.js';
import { stripUndeclaredConfigParams } from '../utils/stripUndeclaredConfigParams.js';
import { adminSocketNamespace } from './realtime/namespace.js';
import { closeHttpServer } from '../utils/coreShutdown.js';
import {
  adminRouteFromBusMessage,
  adminRoutesFromState,
  adminRoutesToAdd,
  adminRoutesToRepair,
  addMissingAdminRoutes,
  sameAdminRoutes,
  upsertAdminRoute,
} from './adminRouteRecovery.js';
import {
  AnnounceLimiter,
  changedStoredKeys,
  applyStateChains,
  declaredFromRoutes,
  entryToken,
  readGeneration,
  type EntryToken,
  chainIntoEntry,
  RouteRegistry,
  unlessExpired,
  upsertGenerated,
  type StateChain,
  staleStateChains,
  stateHighWater,
  type DeclaredChains,
  effectiveChain,
  indexStoredChains,
  indexStoredMiddleware,
  parseMiddlewarePatchedEvent,
  patchWrites,
  planMiddlewarePatch,
  planRegistration,
  planTrustedRegistration,
  reappliedChain,
  RegistrationPlan,
  routeKey,
  StoredChain,
  StoredChainIndex,
  StoredMiddleware,
  StoredPatchIndex,
} from './middlewarePatch.js';
import { createSingleFlight } from '../utils/singleFlight.js';
import { createReplayRequester } from '../utils/replayRequest.js';
import { readMonitorConfig } from '../utils/moduleHealthState.js';

// Lets the sending core's database write land before stored middleware is applied.
const BUS_APPLY_DELAY_MS = 3000;
const STATE_WRITE_BOUND_MS = 5000;
export const MIDDLEWARE_PATCHED_EVENT = 'admin:middleware-patched';

export default class AdminModule {
  grpcSdk: ConduitGrpcSdk;
  readonly config: convict.Config<ConfigSchema> = convict(AppConfigSchema);
  private _router!: ConduitRoutingController;
  private readonly _readinessService: ReadinessService;
  private _sdkRoutes: ConduitRoute[];
  private readonly _grpcRoutes: {
    [field: string]: RegisterAdminRouteRequest_PathDefinition[];
  } = {};
  private readonly _moduleUrls = new Map<string, string>();
  private databaseHandled = false;
  private hasAppliedMiddleware: string[] = [];
  // Copy of the AdminMiddleware rows; null until the first successful read.
  private _storedMiddleware: StoredPatchIndex | null = null;
  // The same for AdminMiddlewareChain records.
  private _storedChains: StoredChainIndex | null = null;
  // Declared chains, state generations and pending state writes per url.
  private _registry = new RouteRegistry();
  private get _registeredBase() {
    return this._registry.base;
  }
  private _refreshTimeout: NodeJS.Timeout | null = null;
  private stopped = false;
  // Asks modules to register again; at most one request per state sync interval.
  private readonly replayRequester = createReplayRequester({
    limiter: new AnnounceLimiter(
      readMonitorConfig(process.env).stateSyncIntervalMs || 30_000,
    ),
    publish: (channel, id) => this.grpcSdk.bus?.publish(channel, id),
    newId: randomUUID,
    now: Date.now,
    warn: message => ConduitGrpcSdk.Logger.warn(message),
    isStopped: () => this.stopped,
  });
  readonly configManager: any;
  // Unexpected request middleware errors are logged at most once a minute per kind.
  private readonly guardDeps = {
    throttle: createFailureLogThrottle(60_000),
    now: Date.now,
    log: (message: string) => ConduitGrpcSdk.Logger.error(message),
  };

  constructor(
    grpcSdk: ConduitGrpcSdk,
    configManager: any,
    coreHealth?: CoreHealthProvider,
  ) {
    this.grpcSdk = grpcSdk;
    this.configManager = configManager;
    this._readinessService = new ReadinessService(
      grpcSdk,
      coreHealth ?? { initialized: false, isGrpcServing: () => false },
      loadReadinessConfig(),
    );
    this._sdkRoutes = [
      adminRoutes.getLoginRoute(this.grpcSdk),
      adminRoutes.getCreateAdminRoute(),
      adminRoutes.getAdminRoute(),
      adminRoutes.getAdminsRoute(),
      adminRoutes.deleteAdminUserRoute(),
      adminRoutes.changePasswordRoute(this.grpcSdk),
      adminRoutes.getReadyRoute(this._readinessService),
      adminRoutes.getLiveRoute(),
      adminRoutes.toggleTwoFaRoute(this.grpcSdk),
      adminRoutes.verifyQrCodeRoute(this.grpcSdk),
      adminRoutes.verifyTwoFaRoute(this.grpcSdk),
      adminRoutes.changeUsersPasswordRoute(),
      adminRoutes.patchRouteMiddlewares(this),
      adminRoutes.getRouteMiddlewares(this),
      adminRoutes.createApiTokenRoute(this.grpcSdk),
      adminRoutes.getApiTokensRoute(),
      adminRoutes.deleteApiTokenRoute(),
      adminRoutes.getRealtimeTicketRoute(),
      configRoutes.getModulesRoute(),
      adminRoutes.getStateExportRoute(this),
      adminRoutes.getStateImportRoute(this),
      adminRoutes.getConfigImportRoute(this),
    ];
    this._router = new ConduitRoutingController(
      this.getHttpPort()!,
      this.getSocketPort()!,
      '/',
      this.grpcSdk,
      1000,
      getSwaggerMetadata,
      { registeredRoutes: { name: 'admin_routes_total' } },
    );
    this._grpcRoutes = {};
    this.registerMetrics();
  }

  async initialize(server: GrpcServer) {
    const previousConfig =
      (await this.configManager.get('admin')) ?? this.config.getProperties();
    await generateConfigDefaults(previousConfig);
    const loadedConfig = await this.configManager.configurePackage(
      'admin',
      previousConfig,
      AdminConfigRawSchema,
    );
    const adminConfig = stripUndeclaredConfigParams(AdminConfigRawSchema, loadedConfig);
    await this.configManager.set('admin', adminConfig, true);
    ConfigController.getInstance().config = adminConfig;
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = path.dirname(__filename);
    await server.addService(
      resolveProtoPath(__dirname, 'core.proto'),
      'conduit.core.Admin',
      {
        registerAdminRoute: this.registerAdminRoute.bind(this),
        patchRouteMiddlewares: this.patchRouteMiddlewares.bind(this),
        socketPush: this.socketPush.bind(this),
      },
    );
  }

  async subscribeToBusEvents() {
    this.grpcSdk.bus!.subscribe('admin:config:update', (config: string) => {
      const parsed = parseBusJson(config);
      if (!parsed.ok) {
        ConduitGrpcSdk.Logger.error(
          `Dropping malformed admin config update: ${parsed.error}`,
        );
        return;
      }
      this.handleConfigUpdate(parsed.value as convict.Config<any>);
    });
    ConfigController.getInstance().config = await this.configManager.get('admin');
    this.onConfig();
    this._router.registerMiddleware(
      guardMiddleware(
        'cors',
        (req: Request, res: Response, next: NextFunction) => {
          const config = ConfigController.getInstance().config;
          if (config.cors.enabled === false) return next();
          cors({
            origin: config.cors.origin.includes(',')
              ? config.cors.origin.split(',')
              : config.cors.origin,
            credentials: config.cors.credentials,
            methods: config.cors.methods,
            allowedHeaders: config.cors.allowedHeaders,
            exposedHeaders: config.cors.exposedHeaders,
            maxAge: config.cors.maxAge,
          })(req, res, next);
        },
        this.guardDeps,
      ),
      true,
    );
    // The probes are registered before the config and auth middlewares so that /live
    // does not depend on Redis.
    this._router.registerMiddleware(
      guardMiddleware(
        'readiness',
        getReadinessMiddleware(() => this._readinessService),
        this.guardDeps,
      ),
      false,
    );
    this._router.registerMiddleware(
      (req: ConduitRequest, res: Response, next: NextFunction) => {
        req['conduit'] = {};
        next();
      },
      true,
    );
    this._router.registerMiddleware(
      guardMiddleware(
        'admin',
        middleware.getAdminMiddleware(this.configManager),
        this.guardDeps,
      ),
      true,
    );

    this._router.registerMiddleware(
      guardMiddleware(
        'auth',
        middleware.getAuthMiddleware(this.grpcSdk, this.configManager),
        this.guardDeps,
      ),
      true,
    );
    this._router.registerMiddleware(helmet(), false);
    this._router.registerMiddleware((req: Request, res: Response, next: NextFunction) => {
      if (
        (req.url.startsWith('/graphql') ||
          req.url.startsWith('/swagger') ||
          req.url.startsWith('/reference')) &&
        req.method === 'GET'
      ) {
        res.removeHeader('Content-Security-Policy');
      }
      next();
    }, false);
  }

  /** Used to update the configuration on the same Core instance (Redis broadcast limitation). */
  handleConfigUpdate(config: convict.Config<any>) {
    // A late bus message during shutdown must not re-bind the socket and MCP ports.
    if (this.stopped) return;
    ConfigController.getInstance().config = config;
    this.onConfig();
  }

  async registerAdminRoute(
    call: GrpcRequest<RegisterAdminRouteRequest>,
    callback: GrpcCallback<Record<string, never>>,
  ) {
    const moduleName = call.metadata!.get('module-name')[0];
    try {
      if (!call.request.routerUrl) {
        const result = this.configManager.getModuleUrlByName(
          call.metadata!.get('module-name')![0] as string,
        );
        if (!result) {
          return callback(grpcCallbackError(errors.ADMIN_ROUTE_REGISTRATION_FAILED));
        }
        call.request.routerUrl = result;
      }
      const plan = this.internalRegisterRoute(
        call.request.routes,
        call.request.routerUrl!,
        moduleName as string,
      );
      // Written even for identical routes, because Redis may have lost the entry.
      this.updateState(
        plan.routes,
        call.request.routerUrl!,
        moduleName as string,
        declaredFromRoutes(call.request.routes),
        { token: this._registry.tokenOf(call.request.routerUrl!) },
      );
      if (plan.changed && this.databaseHandled) {
        this.scheduleMiddlewareApply(plan.needsApply ? 0 : undefined);
      }
    } catch (err) {
      ConduitGrpcSdk.Logger.error(err as Error);
      return callback(grpcCallbackError(errors.ADMIN_ROUTE_REGISTRATION_FAILED));
    }
    callback(null, {});
  }

  async socketPush(
    call: GrpcRequest<SocketPushRequest>,
    callback: GrpcCallback<Record<string, never>>,
  ) {
    try {
      const moduleName = call.metadata?.get('module-name')?.[0] as string | undefined;
      const socketData: SocketPush = {
        event: call.request.event,
        data: call.request.data ? JSON.parse(call.request.data) : undefined,
        receivers: call.request.receivers,
        rooms: call.request.rooms,
        namespace: adminSocketNamespace(moduleName),
      };
      await this._router.socketPush(socketData);
    } catch (err) {
      ConduitGrpcSdk.Logger.error(err as Error);
      return callback(grpcCallbackError(errors.ADMIN_SOCKET_PUSH_FAILED));
    }
    callback(null, {});
  }

  registerRoute(route: ConduitRoute): void {
    const duplicate = this._sdkRoutes.findIndex(
      known =>
        known.input.action === route.input.action &&
        known.input.path === route.input.path,
    );
    if (duplicate === -1) {
      this._sdkRoutes.push(route);
    } else {
      this._sdkRoutes[duplicate] = route;
    }
    this._router.registerConduitRoute(route);
    this.cleanupRoutes();
  }

  registerConfigRoutes(moduleName: string, configSchema: any) {
    this.registerRoute(configRoutes.getMonoConfigRoute(this.grpcSdk));
    this.registerRoute(
      configRoutes.getModuleConfigRoute(this.grpcSdk, moduleName, configSchema),
    );
    this.registerRoute(
      configRoutes.setModuleConfigRoute(
        this.grpcSdk,
        this.configManager,
        moduleName,
        configSchema,
      ),
    );
  }

  public internalRegisterRoute(
    routes: RegisterAdminRouteRequest_PathDefinition[],
    url: string,
    moduleName?: string,
    // Routes from the bus or the shared state are taken as sent (planTrustedRegistration).
    trusted = false,
    // Chains the sender says the module declared; absent in entries from older cores.
    declared?: DeclaredChains,
    // Generation of the state entry or bus message the routes came with.
    token?: EntryToken,
  ): RegistrationPlan<RegisterAdminRouteRequest_PathDefinition> {
    // Modules register again after a core rollout; identical routes must not rebuild the
    // router, so they are compared after the stored patches are applied.
    const sameModule =
      moduleName === undefined || this._moduleUrls.get(moduleName) === url;
    const held = sameModule ? this._grpcRoutes[url] : undefined;
    const originalRoutes = routes;
    if (!trusted) {
      // Patches are stored for the paths served, but modules send paths without their name.
      setServedPaths(routes as RouteT[], moduleName);
    }
    const plan = trusted
      ? planTrustedRegistration(held, routes)
      : planRegistration(held, routes, this._storedMiddleware, {
          isRegistered: name => this._router.hasMiddleware(name),
          onUnregistered: (name, route) => this.warnUnregisteredMiddleware(name, route),
          chains: this._storedChains,
        });
    // Keeps the unpatched routes to tell declared middlewares from injected ones.
    this._registry.register({
      url,
      routes: originalRoutes,
      trusted,
      declared,
      token,
    });
    if (!plan.changed) return plan;
    routes = plan.routes;
    if (plan.needsApply) {
      this.markUnapplied(url);
    }
    let processedRoutes: (ConduitRoute | ConduitMiddleware | ConduitSocket)[] = [];

    const regularRoutes: RegisterAdminRouteRequest_PathDefinition[] = [];
    for (const route of routes) {
      regularRoutes.push(route as RegisterAdminRouteRequest_PathDefinition);
    }
    if (regularRoutes.length > 0) {
      processedRoutes = grpcToConduitRoute(
        'Admin',
        {
          routes: regularRoutes as RouteT[],
          routerUrl: url,
        },
        undefined,
        this.grpcSdk.grpcToken,
      );
    }

    processedRoutes.forEach(r => {
      if (r instanceof ConduitRoute) {
        (ConduitGrpcSdk.Logger as IConduitLogger).http(
          `New admin route registered: ${r.input.action} ${r.input.path} handler url: ${url}`,
        );
        this._router.registerConduitRoute(r);
      } else if (r instanceof ConduitMiddleware) {
        ConduitGrpcSdk.Logger.log(
          `New admin middleware registered: ${r.input.path} handler url: ${url}`,
        );
        this._router.registerRouteMiddleware(r, url);
      } else if (r instanceof ConduitSocket) {
        ConduitGrpcSdk.Logger.log(
          `New admin socket registered: ${r.input.path} handler url: ${url}`,
        );
        this._router.registerConduitSocket(r);
      }
    });
    if (moduleName) {
      const previousUrl = this._moduleUrls.get(moduleName);
      if (previousUrl !== undefined && previousUrl !== url) {
        // Module moved: let cleanupRoutes drop paths registered at the old url.
        delete this._grpcRoutes[previousUrl];
        this._registry.forget(previousUrl);
      }
      this._moduleUrls.set(moduleName, url);
    }
    // @ts-ignore
    this._grpcRoutes[url] = routes;
    this.cleanupRoutes();
    return plan;
  }

  async setConfig(moduleConfig: any) {
    const previousConfig = await this.configManager.get('admin');
    let config = merge(previousConfig, moduleConfig);
    await generateConfigDefaults(config);
    config = stripUndeclaredConfigParams(AppConfigSchema, config);
    try {
      this.config.load(config).validate({
        allowed: 'strict',
      });
    } catch (e) {
      (this.config as unknown) = convict(AppConfigSchema);
      this.config.load(previousConfig);
      throw new ModuleError({
        ...errors.CONFIG_VALIDATION_FAILED,
        message: (e as Error).message,
      });
    }
    config = this.config.getProperties();
    this.grpcSdk.bus!.publish('core:config:update', JSON.stringify(config));
    ConfigController.getInstance().config = config;
    this.onConfig();
    return config;
  }

  protected onConfig() {
    if (this.stopped) return;
    let restEnabled = ConfigController.getInstance().config.transports.rest;
    const graphqlEnabled = ConfigController.getInstance().config.transports.graphql;
    if (!restEnabled && !graphqlEnabled) {
      ConduitGrpcSdk.Logger.warn(
        'Cannot disable both REST and GraphQL admin transport APIs. Falling back to REST...',
      );
      restEnabled = true;
    }
    if (restEnabled) {
      this._router.initRest();
    } else {
      this._router.stopRest();
    }
    if (graphqlEnabled) {
      this._router.initGraphQL();
    } else {
      this._router.stopGraphQL();
    }
    if (ConfigController.getInstance().config.transports.sockets) {
      this._router.initSockets();
    } else {
      this._router.stopSockets();
    }
    if (ConfigController.getInstance().config.transports.mcp !== false) {
      this._router.initMCP();
    } else {
      this._router.stopMCP();
    }
  }

  private getHttpPort() {
    const value = process.env['ADMIN_HTTP_PORT'] ?? '3030';
    const port = parseInt(value, 10);
    if (isNaN(port)) {
      ConduitGrpcSdk.Logger.error(`Invalid HTTP port value: ${port}`);
      process.exit(-1);
    }
    if (port >= 0) {
      return port;
    }
  }

  private getSocketPort() {
    const value = process.env['ADMIN_SOCKET_PORT'] ?? '3031';
    const port = parseInt(value, 10);
    if (isNaN(port)) {
      ConduitGrpcSdk.Logger.error(`Invalid Socket port value: ${port}`);
      process.exit(-1);
    }
    if (port >= 0) {
      return port;
    }
  }

  private registerAdminRoutes() {
    this._sdkRoutes.forEach(route => {
      this._router.registerConduitRoute(route);
    }, this);
  }

  private registerMetrics() {
    Object.values(metricsSchema).forEach(metric => {
      ConduitGrpcSdk.Metrics?.registerMetric(metric.type, metric.config);
    });
  }

  // Admin route state sync
  //
  // The routes of each module url exist in memory (`_grpcRoutes`), in one entry of the
  // shared Redis state (`state.routes`) and in the `admin` bus message that announces a
  // registration to the other cores. Bus messages can be lost or reordered, so the state
  // entry wins: on every state sync a core takes an entry that differs from what it holds,
  // writes back an entry that Redis lost, and retries a registration whose state write
  // failed (a retry also writes the entry again when it is gone). Each entry has a generation number that grows with every write. A retry only
  // succeeds if the entry still has the generation the module registered on, so it cannot
  // overwrite a later registration. If Redis went back to a lower generation (failover,
  // restore), the core writes its own copy back and asks modules to register again.
  // Middleware patches are stored in the database; a copy is kept in memory and applied on
  // top of each route's declared chain.
  private lastStateRoutes?: string;
  private routeRepairRunning = false;

  private markUnapplied(url: string) {
    this.hasAppliedMiddleware = this.hasAppliedMiddleware.filter(key => key !== url);
  }

  private moduleNamesByUrl() {
    const byUrl = new Map<string, string>();
    for (const [moduleName, url] of this._moduleUrls) byUrl.set(url, moduleName);
    return byUrl;
  }

  /**
   * Adds the routes in the shared state for modules and urls this core has none of, in
   * case their bus message was lost. Never replaces or removes a route.
   */
  syncRoutesFromState(state: unknown) {
    const stored = (state as { routes?: unknown } | undefined)?.routes;
    if (!Array.isArray(stored) || stored.length === 0) return;
    const serialized = JSON.stringify(stored);
    if (serialized === this.lastStateRoutes) return;
    let applied = true;
    let needsApply = false;
    for (const entry of adminRoutesToAdd<RegisterAdminRouteRequest_PathDefinition>(
      state,
      {
        hasUrl: url => this._grpcRoutes[url] !== undefined,
        hasModule: moduleName => this._moduleUrls.has(moduleName),
      },
    )) {
      try {
        this.internalRegisterRoute(
          entry.routes,
          entry.url,
          entry.moduleName,
          true,
          entry.declared,
          entryToken(entry),
        );
        this.markUnapplied(entry.url);
        needsApply = true;
      } catch (err) {
        applied = false;
        ConduitGrpcSdk.Logger.error(err as Error);
      }
    }
    // A failed entry is not marked, so the next sync retries it.
    if (applied) this.lastStateRoutes = serialized;
    if (needsApply && this.databaseHandled) {
      this.scheduleMiddlewareApply(BUS_APPLY_DELAY_MS);
    }
  }

  /**
   * Compares the routes this core holds with the shared state and settles each url
   * (see reconcileAction): takes a differing entry, retries a pending write, or restores
   * an entry that went back to an older generation.
   * `refreshed` resolves to whether the stored middleware copy was just re-read.
   */
  private async reconcileHeldRoutes(
    state: unknown,
    refreshed: boolean | Promise<boolean>,
    mark: ReadonlyMap<string, number> = this._registry.mark(),
  ) {
    const entries = adminRoutesFromState<RegisterAdminRouteRequest_PathDefinition>(state);
    // Urls whose seen generation must not be recorded from this read.
    const unsettled = new Set<string>();
    const urlToModule = this.moduleNamesByUrl();
    for (const entry of entries) {
      const url = entry.url;
      const held = this._grpcRoutes[url];
      if (!held) continue;
      // This url was registered after the state was read.
      if (this._registry.moved(mark, url)) {
        unsettled.add(url);
        continue;
      }
      try {
        const differs = this._registry.entryDiffers(url, held, entry, sameAdminRoutes);
        const action = this._registry.reconcile(url, entryToken(entry), differs);
        if (action === 'take') {
          const plan = this.internalRegisterRoute(
            entry.routes,
            url,
            entry.moduleName,
            true,
            entry.declared,
            entryToken(entry),
          );
          this.markUnapplied(url);
          if (this.databaseHandled) this.scheduleMiddlewareApply(BUS_APPLY_DELAY_MS);
          if (plan.changed) this.cleanupRoutes();
          ConduitGrpcSdk.Logger.warn(`Took the registration of ${url} from the state`);
        } else if (action === 'restore') {
          // The state went back to an older entry (Redis lost its last write in a failover,
          // or a backup was restored). Write our newer copy back, provided the entry is
          // still the one we read, and ask modules to register again.
          unsettled.add(url);
          ConduitGrpcSdk.Logger.warn(
            `The shared state of ${url} went back, restoring it from the routes held`,
          );
          this.updateState(held, url, urlToModule.get(url), this.declaredOfUrl(url), {
            restore: true,
            expect: entryToken(entry),
          });
        } else if (action === 'clear') {
          this._registry.written(url, entryToken(entry));
        } else if (action === 'retry') {
          this.updateState(held, url, urlToModule.get(url), this.declaredOfUrl(url), {
            token: this._registry.tokenOf(url),
            expect: this._registry.pendingOn(url),
          });
        }
      } catch (err) {
        ConduitGrpcSdk.Logger.error(err as Error);
      }
    }
    // A later read with a lower generation than recorded here means the state went back.
    this._registry.sawState(entries, Object.keys(this._grpcRoutes), unsettled);
    // Bounded, so that a hanging database read cannot block the sync.
    const fresh = await this.writeBounded(() => Promise.resolve(refreshed)).catch(
      () => false,
    );
    await this.reconcileChains(state, fresh as boolean);
  }

  /**
   * The chain each held route should have, the same on every core: its declared chain plus
   * the stored patches.
   */
  private expectedChains() {
    // Keyed by url: two modules may register the same action and path.
    const expected = new Map<string, Map<string, string[]>>();
    if (!this._storedMiddleware || !this._storedChains) return expected;
    for (const [url, routes] of Object.entries(this._grpcRoutes)) {
      for (const route of routes) {
        const options = route.options;
        if (route.isMiddleware || !options?.path || !options.action) continue;
        const key = routeKey(options.action, options.path);
        const declared = this._registry.chainOf(url, key);
        if (!declared) continue;
        const rows = this._storedMiddleware.get(key) ?? [];
        if (!expected.has(url)) expected.set(url, new Map());
        expected
          .get(url)!
          .set(key, effectiveChain(declared, rows, this._storedChains.get(key)));
      }
    }
    return expected;
  }

  /** Gives every held route its expected chain, in memory; returns the changed routes. */
  private correctChains(): string[] {
    const corrected: string[] = [];
    const expected = this.expectedChains();
    for (const [url, routes] of Object.entries(this._grpcRoutes)) {
      for (const route of routes) {
        const options = route.options;
        if (route.isMiddleware || !options?.path || !options.action) continue;
        const key = routeKey(options.action, options.path);
        const chain = expected.get(url)?.get(key);
        if (!chain || isDeepStrictEqual(options.middlewares ?? [], chain)) continue;
        try {
          this.setGrpcRouteMiddleware(url, routes.indexOf(route), chain);
          corrected.push(key);
          this._router.patchRouteMiddlewares({
            path: options.path,
            action: options.action as ConduitRouteActions,
            middlewares: chain,
          });
        } catch (err) {
          // One failing route must not stop the others.
          ConduitGrpcSdk.Logger.error(err as Error);
        }
      }
    }
    return corrected;
  }

  private async reconcileChains(state: unknown, refreshed: boolean) {
    // A stale copy may predate another core's patch, so only a fresh one is used.
    if (this._patchesInFlight > 0 || !refreshed) return;
    for (const key of this.correctChains()) {
      ConduitGrpcSdk.Logger.warn(
        `Chain of ${key} corrected to what its module declared and the stored patches give`,
      );
    }
    if (this.staleStateByUrl(state).size === 0) return;
    await this.writeBounded(live =>
      this.grpcSdk.state!.modifyState(
        unlessExpired(live, async (existing: Indexable) => {
          if (this._patchesInFlight > 0) return existing ?? {};
          let next = existing ?? {};
          for (const [url, chains] of this.staleStateByUrl(existing)) {
            next = applyStateChains(next, url, chains).state;
          }
          return next;
        }),
      ),
    );
  }

  /** The state chains that differ from the expected ones, for this core's own entries. */
  private staleStateByUrl(state: unknown) {
    const byUrl = new Map<string, StateChain[]>();
    const expected = this.expectedChains();
    if (expected.size === 0) return byUrl;
    for (const entry of adminRoutesFromState(state)) {
      const url = entry.url;
      const held = this._grpcRoutes[url];
      if (!held) continue;
      const differs = this._registry.entryDiffers(url, held, entry, sameAdminRoutes);
      const ours = entry.declared !== undefined && !differs;
      const stale = staleStateChains([entry], () =>
        ours ? key => expected.get(url)?.get(key) : undefined,
      );
      if (stale.length > 0) byUrl.set(url, stale);
    }
    return byUrl;
  }

  /** Runs the state sync for `state.routes`, one run at a time. */
  repairRoutesInState(snapshot: unknown, refreshed: boolean | Promise<boolean> = true) {
    if (this.stopped || this.routeRepairRunning) return;
    this.routeRepairRunning = true;
    // Registrations after this point make the state read below stale for their url.
    const mark = this._registry.mark();
    this.readStateFresh(snapshot)
      .then(async state => {
        if (state === undefined) return;
        await this.restoreMissingRoutes(state).catch(err =>
          ConduitGrpcSdk.Logger.error(
            `Admin routes: could not restore state entries: ${
              err instanceof Error ? err.message : String(err)
            }`,
          ),
        );
        await this.reconcileHeldRoutes(state, refreshed, mark).catch(err =>
          ConduitGrpcSdk.Logger.warn(
            `Admin routes: reconciling held routes failed: ${(err as Error)?.message}`,
          ),
        );
      })
      .catch(err => {
        ConduitGrpcSdk.Logger.error(
          `Admin routes: could not restore state entries: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      })
      .finally(() => {
        this.routeRepairRunning = false;
        this.replayRequester.flush();
      });
  }

  /** Reads the shared state; undefined when the read fails. */
  private async readStateFresh(snapshot: unknown): Promise<unknown | undefined> {
    const state = this.grpcSdk.state;
    if (!state || typeof state.getState !== 'function') return snapshot;
    try {
      const raw = (await this.writeBounded(() => state.getState())) as string | undefined;
      if (!raw || raw.length === 0) return {};
      return JSON.parse(raw);
    } catch (err) {
      ConduitGrpcSdk.Logger.warn(
        `Admin routes: could not read the state again: ${(err as Error)?.message}`,
      );
      return undefined;
    }
  }

  private async restoreMissingRoutes(state: unknown) {
    const urlToModule = this.moduleNamesByUrl();
    const memory = Object.entries(this._grpcRoutes).flatMap(([url, routes]) => {
      const moduleName = urlToModule.get(url);
      return moduleName
        ? [
            {
              url,
              moduleName,
              routes,
              declared: this.declaredOfUrl(url),
            },
          ]
        : [];
    });
    const missing = adminRoutesToRepair(
      state,
      memory,
      moduleName => this.configManager.getModuleUrlByName(moduleName) !== undefined,
    );
    if (missing.length === 0) return;
    let added: { url: string; moduleName?: string; generation?: number }[] = [];
    await this.writeBounded(live =>
      this.grpcSdk.state!.modifyState(
        unlessExpired(live, async (existingState: Indexable) => {
          const result = addMissingAdminRoutes(
            existingState,
            missing,
            (entries, entry, current) =>
              upsertGenerated(entries, entry, sameAdminRoutes, {
                floor: Math.max(
                  stateHighWater(current),
                  this._registry.highestSeen(entry.url),
                ),
              }).generation,
          );
          added = result.added;
          return result.state;
        }),
      ),
    );
    for (const entry of added) {
      this._registry.written(entry.url, entry.generation ?? 'unnumbered');
    }
    if (added.length > 0) {
      ConduitGrpcSdk.Logger.warn(
        `Admin routes: restored missing state entries for ${added
          .map(entry => entry.moduleName)
          .join(', ')}`,
      );
      this.replayRequester.request();
    }
  }

  private async highAvailability() {
    this.grpcSdk.bus!.subscribe('admin', (message: string) => {
      this.applyAdminBusMessage(message);
    });
    // The message only names the route; each core reads the rows from the database.
    this.grpcSdk.bus!.subscribe(MIDDLEWARE_PATCHED_EVENT, (message: string) => {
      if (!parseMiddlewarePatchedEvent(message)) {
        ConduitGrpcSdk.Logger.error('Dropping malformed middleware-patched message');
        return;
      }
      if (this.stopped || !this.databaseHandled) return;
      this.refreshStoredMiddleware().catch(err =>
        ConduitGrpcSdk.Logger.warn(
          `Refreshing stored middleware failed: ${(err as Error)?.message}`,
        ),
      );
    });
    try {
      await this.recoverRoutesFromState();
    } catch (err) {
      ConduitGrpcSdk.Logger.error(err as Error);
    }
  }

  /** Rebuilds admin routes from the shared state after a restart. */
  private async recoverRoutesFromState() {
    const raw = await this.grpcSdk.state!.getState();
    if (!raw || raw.length === 0) {
      this.cleanupRoutes();
      return;
    }
    let state: unknown;
    try {
      state = JSON.parse(raw);
    } catch (err) {
      ConduitGrpcSdk.Logger.error(
        `Failed to parse persisted admin state: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      this.cleanupRoutes();
      return;
    }
    const entries = adminRoutesFromState<RegisterAdminRouteRequest_PathDefinition>(state);
    for (const entry of entries) {
      // Registered here before this ran: the state sync settles it.
      if (this._registry.isPending(entry.url)) continue;
      try {
        this.internalRegisterRoute(
          entry.routes,
          entry.url,
          entry.moduleName,
          true,
          entry.declared,
          entryToken(entry),
        );
        this.markUnapplied(entry.url);
      } catch (err) {
        ConduitGrpcSdk.Logger.error(err as Error);
      }
    }
    // The state may have missed a patch, or be a restored backup: the rows win over it.
    // Read after it, so that they are not older than what it holds.
    await this.refreshStoredMiddlewareCopy();
    if (entries.length > 0 && this.databaseHandled) {
      this.scheduleMiddlewareApply(BUS_APPLY_DELAY_MS);
    }
    ConduitGrpcSdk.Logger.log('Recovered routes');
  }

  private applyAdminBusMessage(message: string) {
    const parsed =
      adminRouteFromBusMessage<RegisterAdminRouteRequest_PathDefinition>(message);
    if (!parsed.ok) {
      ConduitGrpcSdk.Logger.error(
        `Dropping malformed admin bus message: ${parsed.error}`,
      );
      return;
    }
    if (!parsed.entry) {
      ConduitGrpcSdk.Logger.error('Dropping admin bus message without routes and url');
      return;
    }
    // Taken as sent; the next state sync corrects an out-of-order message.
    try {
      const plan = this.internalRegisterRoute(
        parsed.entry.routes,
        parsed.entry.url,
        parsed.entry.moduleName,
        true,
        parsed.entry.declared,
        readGeneration(parsed.entry.generation) ?? 'unnumbered',
      );
      this.markUnapplied(parsed.entry!.url);
      if (this.databaseHandled) this.scheduleMiddlewareApply(BUS_APPLY_DELAY_MS);
      if (!plan.changed) return;
    } catch (err) {
      ConduitGrpcSdk.Logger.error(err as Error);
    }
    this.cleanupRoutes();
  }

  /**
   * Writes a registration to the shared state and publishes it to the other cores. A
   * failed write leaves it pending; the state sync retries with `expect`.
   */
  private updateState(
    routes: RegisterAdminRouteRequest_PathDefinition[],
    url: string,
    moduleName?: string,
    declared?: DeclaredChains,
    origin: { token?: number; expect?: EntryToken; restore?: boolean } = {},
  ) {
    if (!this.grpcSdk.state) return;
    let result: { changed: boolean; refused: boolean; generation?: number } | undefined;
    this.writeBounded(live =>
      this.grpcSdk.state!.modifyState(
        unlessExpired(live, async (existingState: Indexable) => {
          if (
            origin.token !== undefined &&
            this._registry.superseded(url, origin.token)
          ) {
            return existingState;
          }
          const entries = adminRoutesFromState(existingState);
          const stored = entries.find(e => e.url === url);
          // Only the first write records the generation the registration was made on.
          if (origin.token !== undefined && origin.expect === undefined) {
            this._registry.observe(url, origin.token, entryToken(stored));
          }
          const upsert = upsertGenerated(
            entries,
            { routes, url, moduleName, declared },
            stored && moduleName !== undefined && stored.moduleName !== moduleName
              ? () => false
              : sameAdminRoutes,
            {
              expect: origin.expect,
              floor: Math.max(
                stateHighWater(existingState),
                this._registry.highestSeen(url),
              ),
            },
          );
          result = upsert;
          // Abandoned under the lock: a refused write past its bound never reports back.
          if (upsert.refused && origin.token !== undefined) {
            this._registry.abandon(url, origin.token);
          }
          return upsert.changed
            ? upsertAdminRoute(existingState, {
                routes,
                url,
                moduleName,
                declared,
                generation: upsert.generation,
              })
            : existingState;
        }),
      ),
    )
      .then(() => {
        if (!result) return;
        if (result.refused) {
          // A later registration exists; the next state sync takes the state.
          if (origin.token !== undefined) this._registry.abandon(url, origin.token);
          return;
        }
        const token = result.generation ?? 'unnumbered';
        if (origin.token !== undefined) this._registry.settled(url, origin.token, token);
        else if (origin.restore) this._registry.written(url, token);
        if (result.changed) {
          this.publishAdminRouteData(routes, url, moduleName, declared, token);
          // the copy written back may not be the module's newest: it knows, ask it
          if (origin.restore) this.replayRequester.request();
        }
        ConduitGrpcSdk.Logger.log('Updated state');
      })
      .catch(() => {
        ConduitGrpcSdk.Logger.error('Failed to update state');
      });
  }

  private publishAdminRouteData(
    routes: RegisterAdminRouteRequest_PathDefinition[],
    url: string,
    moduleName?: string,
    declared?: DeclaredChains,
    generation?: EntryToken,
  ) {
    this.grpcSdk.bus!.publish(
      'admin',
      JSON.stringify({
        routes,
        url,
        moduleName,
        declared,
        generation: typeof generation === 'number' ? generation : undefined,
      }),
    );
  }

  public async handleDatabase() {
    // Models are registered by ConfigManager.
    this.scheduleMiddlewareApply();
    this.databaseHandled = true;
    // Loaded first so that registering modules are patched before being served.
    await this.refreshStoredMiddleware().catch(err =>
      ConduitGrpcSdk.Logger.warn(
        `Could not load stored middleware before recovery: ${(err as Error)?.message}`,
      ),
    );
    this.bootstrapAdmin().catch(e => ConduitGrpcSdk.Logger.error(e));
    this.registerAdminRoutes();
    this.highAvailability().catch(() => {
      ConduitGrpcSdk.Logger.error('Failed to recover state');
    });
  }

  private async bootstrapAdmin() {
    const admins = models.Admin.getInstance();
    const logger = ConduitGrpcSdk.Logger;
    const hash = (password: string) =>
      hashPassword(password, ConfigController.getInstance().config.auth.hashRounds);
    const output = (banner: string) => process.stdout.write(`${banner}\n`);
    const created = await ensureInitialAdmin({
      countAdmins: () => admins.countDocuments({}),
      hashPassword: hash,
      createAdmin: admin => admins.create(admin),
      output,
    });
    if (created) return;
    await rotateDefaultAdminPassword({
      findDefaultAdmin: () =>
        admins.findOne({ username: INITIAL_ADMIN_USERNAME }, { select: '+password' }),
      comparePasswords,
      hashPassword: hash,
      updateAdmin: async (adminId, expectedPasswordHash, update) => {
        try {
          const updated = await admins.updateOne(
            { _id: adminId, password: expectedPasswordHash },
            update,
          );
          return !!updated;
        } catch (e) {
          if ((e as { code?: number } | null)?.code === status.NOT_FOUND) return false;
          throw e;
        }
      },
      output,
      logger,
    });
  }

  private cleanupRoutes() {
    const routes: { action: string; path: string }[] = [];
    // Admin routes
    routes.push(
      { action: ConduitRouteActions.POST, path: '/login' },
      { action: ConduitRouteActions.GET, path: '/modules' },
    );
    // Package routes
    this._sdkRoutes.forEach((route: ConduitRoute) => {
      routes.push({ action: route.input.action, path: route.input.path });
    });
    // Module routes
    Object.keys(this._grpcRoutes).forEach((grpcRoute: string) => {
      const routesArray = this._grpcRoutes[grpcRoute];
      routes.push(
        ...routesArray.map((route: any) => {
          return { action: route.options.action, path: route.options.path };
        }),
      );
    });
    this._router.cleanupRoutes(routes);
  }

  async patchRouteMiddlewares(
    call: GrpcRequest<PatchRouteMiddlewaresRequest>,
    callback: GrpcCallback<Record<string, never>>,
  ) {
    const { path, action, middlewares } = call.request;
    try {
      const moduleUrl = await this.grpcSdk.config.getModuleUrlByName(
        call.metadata!.get('module-name')![0] as string,
      );
      if (!moduleUrl) {
        return callback(grpcCallbackError(errors.ADMIN_MIDDLEWARE_PATCH_FAILED));
      }
      await this._patchRouteMiddlewares(path, action, middlewares, moduleUrl.url);
    } catch (e) {
      return callback(grpcCallbackError(e, errors.ADMIN_MIDDLEWARE_PATCH_FAILED));
    }
    callback(null, {});
  }

  async _patchRouteMiddlewares(
    path: string,
    action: string,
    middlewares: string[],
    moduleUrl?: string,
    // False when re-applying patches that are already stored.
    persist = true,
  ) {
    /* When moduleUrl is missing, the function is triggered by the admin patchRouteMiddlewares endpoint handler
     moduleUrl is used for permission checks when removing a middleware that belongs to another module from a route */
    const byAdmin = !moduleUrl;
    if (!moduleUrl) {
      moduleUrl = await this.grpcSdk.config.getModuleUrlByName('core').then(r => r.url);
    }
    if (persist && (!this._storedMiddleware || !this._storedChains)) {
      await this.refreshStoredMiddleware();
    }
    const { url, routeIndex } = this.findGrpcRoute(path, action);
    if (persist) {
      return this.storeAndApplyPatch(path, action, middlewares, moduleUrl!, byAdmin);
    }
    await this.writeBounded(live =>
      this.updateStateForMiddlewarePatch(middlewares, path, action, live),
    );
    // A refresh during the await may have changed the rows; rebuild the chain from them.
    middlewares = await this.settleStoredChain(
      url,
      routeIndex,
      path,
      action,
      middlewares,
    );
    this.setGrpcRouteMiddleware(url, routeIndex, middlewares);
    this._router.patchRouteMiddlewares({
      path: path,
      action: action as ConduitRouteActions,
      middlewares: middlewares,
    });
  }

  /**
   * Stores a caller's patch, applies it in memory and in the shared state, and announces
   * it. It is planned in the transaction from the stored rows, as the copy may be stale.
   */
  private async storeAndApplyPatch(
    path: string,
    action: string,
    middlewares: string[],
    moduleUrl: string,
    byAdmin: boolean,
  ) {
    const key = routeKey(action, path);
    // Makes a refresh that read the rows before this write discard its result.
    this._patchesInFlight++;
    this._patchEpoch++;
    let failure: unknown;
    let patchResult!: { patched: string[]; kept: string[] };
    try {
      const plan = await this.storeMiddlewarePatch(
        path,
        action,
        middlewares,
        moduleUrl,
        byAdmin,
      );
      patchResult = plan;
      this._storedMiddleware?.set(key, plan.rows);
      if (plan.chain) this._storedChains?.set(key, plan.chain);
      else this._storedChains?.delete(key);
      const found = this.tryFindGrpcRoute(path, action);
      if (found) {
        this.setGrpcRouteMiddleware(found.url, found.routeIndex, plan.patched);
        this._router.patchRouteMiddlewares({
          path,
          action: action as ConduitRouteActions,
          middlewares: plan.patched,
        });
      }
    } catch (e) {
      failure = e;
    } finally {
      this._patchesInFlight--;
      this._patchEpoch++;
    }
    if (!failure) {
      // On failure the patch stays stored; other cores read it from the database.
      await this.writeStateBounded(patchResult.patched, path, action).catch(err =>
        ConduitGrpcSdk.Logger.warn(
          `Shared state of ${action} ${path} not updated (${(err as Error)?.message}); the stored patch is applied from the database`,
        ),
      );
    }
    if (failure) {
      await this.convergeAfterFailedPatch(path, action, failure);
      throw failure;
    }
    try {
      this.grpcSdk.bus!.publish(
        MIDDLEWARE_PATCHED_EVENT,
        JSON.stringify({ path, action }),
      );
    } catch (err) {
      ConduitGrpcSdk.Logger.warn(
        `Could not announce the middleware patch of ${action} ${path}: ${(err as Error)?.message}`,
      );
    }
    return { chain: patchResult.patched, kept: patchResult.kept };
  }

  /**
   * Writes the patched chain to the shared state. A write queued while Redis was down may
   * land late; `reconcileChains` corrects the state on the next state sync.
   */
  private writeStateBounded(chain: string[], path: string, action: string) {
    return this.writeBounded(live =>
      this.updateStateForMiddlewarePatch(chain, path, action, live),
    );
  }

  /**
   * Rejects a state write after STATE_WRITE_BOUND_MS, as the Redis client queues commands
   * without a timeout. `live` tells the write whether the bound has passed.
   */
  private writeBounded(start: (live: () => boolean) => Promise<unknown>) {
    const deadline = Date.now() + STATE_WRITE_BOUND_MS;
    const write = start(() => Date.now() <= deadline);
    write.catch(() => {});
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('timed out waiting for the shared state')),
        STATE_WRITE_BOUND_MS,
      );
      timer.unref();
    });
    return Promise.race([write, bound]).finally(() => clearTimeout(timer));
  }

  private declaredOfUrl(url: string): DeclaredChains | undefined {
    return this._registry.declaredOf(this._grpcRoutes[url] ?? [], url);
  }

  private tryFindGrpcRoute(path: string, action: string) {
    try {
      return this.findGrpcRoute(path, action);
    } catch {
      return null;
    }
  }

  /**
   * Re-reads the stored middleware after a failed patch. Without transactions (standalone
   * MongoDB) the patch may be partly written.
   */
  private async convergeAfterFailedPatch(path: string, action: string, cause: unknown) {
    ConduitGrpcSdk.Logger.warn(
      `Middleware patch of ${action} ${path} failed (${(cause as Error)?.message}); re-reading the stored patch`,
    );
    try {
      await this.refreshStoredMiddleware();
      const found = this.tryFindGrpcRoute(path, action);
      if (found) {
        await this.writeStateBounded(
          this.getGrpcRoute(found.url, found.routeIndex)!.options!.middlewares ?? [],
          path,
          action,
        );
      }
    } catch (err) {
      ConduitGrpcSdk.Logger.log(
        `Could not re-read the stored middleware of ${action} ${path}: ${(err as Error)?.message}`,
      );
    }
  }

  /**
   * Rebuilds the chain after its state write, repeating the write while the stored rows
   * keep changing it. Returns the final chain.
   */
  private async settleStoredChain(
    url: string,
    routeIndex: number,
    path: string,
    action: string,
    written: string[],
  ) {
    const key = routeKey(action, path);
    for (let pass = 0; pass < 3; pass++) {
      const held = this.getGrpcRoute(url, routeIndex)!.options!.middlewares ?? [];
      const latest = effectiveChain(
        this._registeredBase.get(key) ?? held,
        this._storedMiddleware?.get(key),
        this._storedChains?.get(key),
      );
      if (isDeepStrictEqual(latest, written)) return written;
      try {
        await this.updateStateForMiddlewarePatch(latest, path, action);
        written = latest;
      } catch (err) {
        await this.updateStateForMiddlewarePatch(held, path, action).catch(() => {});
        throw err;
      }
    }
    // The rows kept changing: the chain served is written back to the state, this apply
    // fails and the next one starts over.
    await this.updateStateForMiddlewarePatch(
      this.getGrpcRoute(url, routeIndex)!.options!.middlewares ?? [],
      path,
      action,
    ).catch(() => {});
    throw new Error(`Stored middleware of ${action} ${path} changed while applying it`);
  }

  /**
   * Plans a patch from the stored rows and writes it in one transaction, in the order
   * given by `patchWrites`. Does not touch the shared state, so a Redis outage cannot hold
   * the transaction open.
   */
  private async storeMiddlewarePatch(
    path: string,
    action: string,
    middlewares: string[],
    moduleUrl: string,
    byAdmin: boolean,
  ) {
    const key = routeKey(action, path);
    // Read after the last await; a refresh may have replaced them.
    const found = this.findGrpcRoute(path, action);
    const served = [
      ...(this.getGrpcRoute(found.url, found.routeIndex)!.options!.middlewares ?? []),
    ];
    const held = {
      rows: this._storedMiddleware?.get(key),
      record: this._storedChains?.get(key),
    };
    const declared = this._registeredBase.get(key);
    return this.grpcSdk.database!.withOptionalTransaction(async db => {
      const rowDocs = await AdminMiddleware.getInstance().findMany(
        { path, action },
        { transaction: db },
      );
      const recordDocs = await AdminMiddlewareChain.getInstance().findMany(
        { path, action },
        { transaction: db },
      );
      const plan = planMiddlewarePatch({
        path,
        action,
        patch: middlewares,
        caller: moduleUrl,
        served,
        held,
        stored: {
          rows: rowDocs as unknown as StoredMiddleware[],
          record: indexStoredChains(recordDocs as unknown as StoredChain[]).get(key),
        },
        declared,
        // Its module may be gone for good, with a route that answers 500 until then.
        mayDeleteRow: row => byAdmin && !this._router.hasMiddleware(row.middleware),
        check: (route, patch, caller) =>
          this._router.filterMiddlewaresPatch(route, patch, caller) as [
            string[],
            string[],
          ],
      });
      this.assertRegistered(plan.injected);
      const rows = AdminMiddleware.getInstance();
      const records = AdminMiddlewareChain.getInstance();
      const recordIds = recordDocs.map(doc => String((doc as { _id: unknown })._id));
      for (const write of patchWrites(
        plan,
        rowDocs as unknown as { _id: string; middleware: string; position: number }[],
        recordDocs as unknown as { _id: string; removed?: string[] }[],
        moduleUrl,
      )) {
        switch (write.op) {
          case 'createRow':
            await rows.create(
              {
                path,
                action,
                middleware: write.middleware,
                position: write.position,
                owner: write.owner,
              },
              { transaction: db },
            );
            break;
          case 'moveRow':
            await rows.findByIdAndUpdate(
              write.id,
              { position: write.position },
              { transaction: db },
            );
            break;
          case 'deleteRow':
            await rows.deleteOne({ _id: write.id }, { transaction: db });
            break;
          case 'setRecord':
            if (recordIds[0]) {
              await records.findByIdAndUpdate(recordIds[0], write.data, {
                transaction: db,
              });
            } else {
              const created = await records.create(
                { path, action, ...write.data },
                { transaction: db },
              );
              recordIds.push(String((created as { _id?: string })._id));
            }
            break;
          case 'clearRecord':
            for (const id of recordIds) {
              await records.deleteOne({ _id: id }, { transaction: db });
            }
            recordIds.length = 0;
            break;
          case 'deleteRecord':
            await records.deleteOne({ _id: write.id }, { transaction: db });
            break;
        }
      }
      // Without transactions two first patches can each create a record; return the
      // chain every replica resolves to.
      const rowsAfter = (await rows.findMany(
        { path, action },
        { transaction: db },
      )) as unknown as StoredMiddleware[];
      const recordAfter = indexStoredChains(
        (await records.findMany(
          { path, action },
          { transaction: db },
        )) as unknown as StoredChain[],
      ).get(key);
      const written = effectiveChain(plan.base, plan.rows, plan.chain ?? undefined);
      if (isDeepStrictEqual(effectiveChain(plan.base, rowsAfter, recordAfter), written)) {
        return plan;
      }
      const settled = effectiveChain(plan.base, rowsAfter, recordAfter);
      ConduitGrpcSdk.Logger.warn(
        `Middleware patch of ${action} ${path} raced another one: the stored chain is served`,
      );
      return { ...plan, patched: settled, rows: rowsAfter, chain: recordAfter ?? null };
    });
  }

  /** Fails the patch for an unregistered middleware, which would make the route answer 500. */
  private assertRegistered(names: string[]) {
    for (const name of names) {
      if (!this._router.hasMiddleware(name)) {
        throw new GrpcError(status.NOT_FOUND, 'Middleware not registered');
      }
    }
  }

  /**
   * Shutdown: stops the scheduled stored-middleware apply and, through `stopped`, the
   * state sync, replay requests and config handling.
   */
  stopBackground() {
    this.stopped = true;
    if (this._refreshTimeout) {
      clearTimeout(this._refreshTimeout);
      this._refreshTimeout = null;
    }
  }

  /**
   * Stops accepting HTTP connections, lets in-flight requests finish within `budgetMs`
   * and destroys the rest. The socket.io server is closed first since its connections are
   * long-lived.
   */
  async closeHttp(budgetMs: number) {
    const closing = closeHttpServer(this._router.server, budgetMs, ms =>
      ConduitGrpcSdk.Sleep(ms).then(() => undefined),
    );
    try {
      this._router.stopSockets();
    } catch (error) {
      ConduitGrpcSdk.Logger.warn(`Closing admin sockets failed: ${String(error)}`);
    }
    if ((await closing) === 'forced') {
      ConduitGrpcSdk.Logger.warn(
        `Admin HTTP server still had open connections after ${budgetMs}ms, destroyed`,
      );
    }
  }

  scheduleMiddlewareApply(delayMs = 3000) {
    if (this.stopped) return;
    if (this._refreshTimeout) {
      clearTimeout(this._refreshTimeout);
      this._refreshTimeout = null;
    }
    this._refreshTimeout = setTimeout(() => {
      this._refreshTimeout = null;
      if (this.stopped) return;
      this.applyStoredMiddleware().catch(err =>
        ConduitGrpcSdk.Logger.error(err as Error),
      );
    }, delayMs);
    this._refreshTimeout.unref();
  }

  private readonly _unregisteredWarned = new Set<string>();

  private warnUnregisteredMiddleware(name: string, route: string) {
    const warning = `${name} ${route}`;
    if (this._unregisteredWarned.has(warning)) return;
    this._unregisteredWarned.add(warning);
    ConduitGrpcSdk.Logger.warn(
      `Stored middleware "${name}" is not registered: admin route ${route} answers 500 until it is, or until an admin removes it from the route`,
    );
  }

  /** Re-reads the stored middleware; resolves to whether the copy was replaced. */
  refreshStoredMiddlewareCopy(): Promise<boolean> {
    if (this.stopped || !this.databaseHandled) return Promise.resolve(false);
    return this.refreshStoredMiddleware().then(
      applied => applied,
      err => {
        ConduitGrpcSdk.Logger.warn(
          `Refreshing stored middleware failed: ${(err as Error)?.message}`,
        );
        return false;
      },
    );
  }

  private _patchesInFlight = 0;
  private _patchEpoch = 0;

  // Reads the rows and re-applies routes whose stored chain changed. A request during a
  // read gets a new read, so an older copy never replaces a newer one.
  private readonly refreshStoredMiddleware = createSingleFlight(() =>
    this.readStoredMiddleware(),
  );

  private async readStoredMiddleware() {
    const epoch = this._patchEpoch;
    const rows = await AdminMiddleware.getInstance().findMany({});
    const chainRecords = await AdminMiddlewareChain.getInstance().findMany({});
    // A patch of this core was written meanwhile, so these rows may predate it.
    if (
      this._storedMiddleware &&
      (this._patchesInFlight > 0 || epoch !== this._patchEpoch)
    ) {
      return false;
    }
    const previous = this._storedMiddleware;
    const previousChains = this._storedChains;
    const next = indexStoredMiddleware(rows);
    const nextChains = indexStoredChains(chainRecords);
    this._storedMiddleware = next;
    this._storedChains = nextChains;
    for (const key of changedStoredKeys(previous, next, previousChains, nextChains)) {
      this.reapplyStoredRoute(
        key,
        previous?.get(key),
        next.get(key),
        previousChains?.get(key),
        nextChains.get(key),
      );
    }
    // Also what registered before the first load, or was recovered from the state.
    this.correctChains();
    return true;
  }

  private reapplyStoredRoute(
    key: string,
    previous: StoredMiddleware[] | undefined,
    next: StoredMiddleware[] | undefined,
    previousChain: StoredChain | undefined,
    nextChain: StoredChain | undefined,
  ) {
    const split = key.indexOf(' ');
    const action = key.slice(0, split);
    const path = key.slice(split + 1);
    try {
      const { url, routeIndex } = this.findGrpcRoute(path, action);
      const chain = reappliedChain(
        this.getGrpcRoute(url, routeIndex).options!.middlewares,
        previous,
        next,
        { previous: previousChain, next: nextChain },
        this._registeredBase.get(key),
      );
      if (!chain) return;
      this.setGrpcRouteMiddleware(url, routeIndex, chain);
      this._router.patchRouteMiddlewares({
        path,
        action: action as ConduitRouteActions,
        middlewares: chain,
      });
      ConduitGrpcSdk.Logger.log(`Stored middleware of ${action} ${path} re-applied`);
    } catch (err) {
      // Not registered here yet; its registration reads the copy.
      if (
        (err as ModuleError)?.conduitCode === errors.ADMIN_ROUTE_NOT_FOUND.conduitCode
      ) {
        return;
      }
      ConduitGrpcSdk.Logger.warn(
        `Re-applying stored middleware to ${action} ${path} failed: ${(err as Error)?.message}`,
      );
    }
  }

  private async applyStoredMiddleware() {
    const threshold = 10000;
    const start = Date.now();
    while (this.grpcSdk.database?.active === false && Date.now() - start < threshold) {
      await ConduitGrpcSdk.Sleep(500);
    }
    if (this.grpcSdk.database?.active === false) {
      ConduitGrpcSdk.Logger.error(
        'Database is not active, cannot apply stored middleware',
      );
      return;
    }
    await this.refreshStoredMiddleware();
    for (const key of Object.keys(this._grpcRoutes)) {
      if (this.stopped) return;
      if (this.hasAppliedMiddleware.includes(key)) {
        continue;
      }
      // A failed patch leaves the url unmarked, so a later registration retries it.
      if (await this.applyStoredMiddlewareTo(key)) this.hasAppliedMiddleware.push(key);
    }
  }

  /** Applies the stored middleware to the routes of one url; false when a patch failed. */
  private async applyStoredMiddlewareTo(key: string): Promise<boolean> {
    let applied = true;
    for (const r of this._grpcRoutes[key] ?? []) {
      if (r.isMiddleware) {
        continue;
      }
      const { path, action, middlewares } = r.options!;
      if (!path || !action) continue;
      const chain = this.storedChainFor(action, path, middlewares);
      if (!chain || isDeepStrictEqual(chain, middlewares ?? [])) {
        continue;
      }
      try {
        await this._patchRouteMiddlewares(path, action, chain, undefined, false);
      } catch (err) {
        applied = false;
        ConduitGrpcSdk.Logger.warn(
          `Applying stored middleware to ${action} ${path} failed: ${(err as Error)?.message}`,
        );
      }
    }
    return applied;
  }

  /**
   * The chain the stored middleware gives a route, or undefined when nothing is stored
   * for it. Routes with a declared chain are checked even with nothing stored.
   */
  private storedChainFor(
    action: string,
    path: string,
    middlewares: string[] | undefined,
  ): string[] | undefined {
    const key = routeKey(action, path);
    const stored = this._storedMiddleware?.get(key);
    const record = this._storedChains?.get(key);
    if ((!stored || stored.length === 0) && !record && !this._registeredBase.has(key)) {
      return undefined;
    }
    return effectiveChain(this._registeredBase.get(key) ?? middlewares, stored, record);
  }

  private async updateStateForMiddlewarePatch(
    middleware: string[],
    path: string,
    action: string,
    live: () => boolean = () => true,
  ) {
    await this.grpcSdk
      .state!.modifyState(
        unlessExpired(live, async (existingState: Indexable) => {
          const state = existingState ?? {};
          // Only update the entry of the registration this core holds.
          const found = this.tryFindGrpcRoute(path, action);
          if (!found) return state;
          return chainIntoEntry(
            state,
            found.url,
            this._grpcRoutes[found.url],
            path,
            action,
            middleware,
            sameAdminRoutes,
          ).state;
        }),
      )
      .catch(ModuleError.rethrow(errors.ADMIN_MIDDLEWARE_PATCH_FAILED));
  }

  findGrpcRoute(path: string, action: string) {
    for (const key of Object.keys(this._grpcRoutes)) {
      const routeArray = this._grpcRoutes[key];
      for (const r of routeArray) {
        if (r.options?.path === path && r.options.action === action) {
          return { url: key, routeIndex: routeArray.indexOf(r) };
        }
      }
    }
    throw new ModuleError(
      errors.ADMIN_ROUTE_NOT_FOUND,
      `Grpc route ${action} ${path} not found`,
    );
  }

  getGrpcRoute(
    url: string,
    routeIndex: number,
  ): RegisterAdminRouteRequest_PathDefinition {
    return this._grpcRoutes[url][routeIndex];
  }

  setGrpcRouteMiddleware(url: string, routeIndex: number, middleware: string[]) {
    this._grpcRoutes[url][routeIndex].options!.middlewares = middleware;
  }
}

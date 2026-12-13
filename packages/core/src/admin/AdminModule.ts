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
  unregisteredStored,
} from './middlewarePatch.js';
import { createSingleFlight } from '../utils/singleFlight.js';
import { createReplayRequester } from '../utils/replayRequest.js';
import { readMonitorConfig } from '../utils/moduleHealthState.js';

// after routes arrive by bus: the sender's database write has landed by then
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
  // In-memory copy of the AdminMiddleware rows, so that (re)registered routes get their
  // stored patches before they are served. Null until the first successful read.
  private _storedMiddleware: StoredPatchIndex | null = null;
  // The same for the removals and orders of patches (AdminMiddlewareChain), read together.
  private _storedChains: StoredChainIndex | null = null;
  // What is known about the registrations this core holds: the chain each route was
  // registered with (before stored patches), which came from the module's own
  // registration here, the registrations whose state write is pending. See RouteRegistry.
  private _registry = new RouteRegistry();
  private get _registeredBase() {
    return this._registry.base;
  }
  private _refreshTimeout: NodeJS.Timeout | null = null;
  private stopped = false;
  // asks the modules to announce again; one request per state sync interval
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
  // an unexpected error in a request middleware is logged, at most once a minute per kind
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
    // Register Middleware
    // The probes answer before the middlewares that read config and check credentials:
    // /live must not depend on Redis, and /ready reports its own status.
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
    // a late bus message after shutdown began must not re-bind the sockets/MCP ports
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
      // always: Redis may have lost the entry that memory still has. The routes with
      // their stored patches, so that a replay never writes the unpatched ones.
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
    // a repeated registration (a module configuring again) replaces the route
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
    // bus and state: taken as sent, see planTrustedRegistration
    trusted = false,
    // what the sender says the module declared (bus, state); absent in older entries
    declared?: DeclaredChains,
    // the change token of the entry or message the routes came with
    token?: EntryToken,
  ): RegistrationPlan<RegisterAdminRouteRequest_PathDefinition> {
    // Modules announce their routes again whenever core may have lost them (a core
    // rollout, for every replica): identical routes must not rebuild the router. The
    // comparison is made after the stored middleware patches were applied to the
    // incoming definitions, so a replay over a patched route is identical too.
    const sameModule =
      moduleName === undefined || this._moduleUrls.get(moduleName) === url;
    const held = sameModule ? this._grpcRoutes[url] : undefined;
    const originalRoutes = routes;
    const plan = trusted
      ? planTrustedRegistration(held, routes)
      : planRegistration(held, routes, this._storedMiddleware, {
          isRegistered: name => this._router.hasMiddleware(name),
          onSkipped: name => this.warnSkippedMiddleware(name),
          chains: this._storedChains,
        });
    // what the module declares, not what the patches made of it: it tells a middleware
    // the module declares from one an admin injected, whose removal is its own to make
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
      this.hasAppliedMiddleware = this.hasAppliedMiddleware.filter(key => key !== url);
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
        moduleName,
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

  private lastStateRoutes?: string;
  private routeRepairRunning = false;

  /**
   * Anti-entropy for admin routes: the `admin` bus message that carries a module's
   * routes to the other cores can be lost. Adds the routes stored in Redis for modules
   * and urls this core has none of, when the stored routes changed since the last
   * fully applied sync. It only adds: it never replaces, moves or removes anything
   * (see adminRoutesToAdd).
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
        this.hasAppliedMiddleware = this.hasAppliedMiddleware.filter(
          key => key !== entry.url,
        );
        needsApply = true;
      } catch (err) {
        applied = false;
        ConduitGrpcSdk.Logger.error(err as Error);
      }
    }
    // a failed entry is retried by the next sync
    if (applied) this.lastStateRoutes = serialized;
    // taken as stored: the stored rows are read again and applied to them
    if (needsApply && this.databaseHandled) {
      this.scheduleMiddlewareApply(BUS_APPLY_DELAY_MS);
    }
  }

  /**
   * Anti-entropy for the routes this core holds, against the shared state. The state is
   * the arbiter, cores hold no ordering of their own (see reconcileAction):
   *  - an entry that differs from what is held (routes apart from chains, or declared
   *    chains) is taken; a missing one is written back by the first core that finds it
   *  - a registration of the module whose state write did not succeed is pending: it is
   *    written (compare-and-swap) while the state is as it was when the module
   *    registered, dropped for the state's entry when someone registered after it
   * Only pending registrations and missing entries are ever written, so two cores cannot
   * undo each other, and a bus message taken out of order is put right here.
   * `refreshed`: the copy of the stored rows was just read, see reconcileChains.
   */
  private async reconcileHeldRoutes(
    state: unknown,
    refreshed: boolean | Promise<boolean>,
    mark: ReadonlyMap<string, number> = this._registry.mark(),
  ) {
    const entries = adminRoutesFromState<RegisterAdminRouteRequest_PathDefinition>(state);
    // urls whose seen token must not be overwritten by this read
    const unsettled = new Set<string>();
    const urlToModule = new Map<string, string>();
    for (const [moduleName, url] of this._moduleUrls) urlToModule.set(url, moduleName);
    for (const entry of entries) {
      const url = entry.url;
      const held = this._grpcRoutes[url];
      if (!held) continue;
      // read before a registration of this url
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
          this.hasAppliedMiddleware = this.hasAppliedMiddleware.filter(
            key => key !== url,
          );
          if (this.databaseHandled) this.scheduleMiddlewareApply(BUS_APPLY_DELAY_MS);
          if (plan.changed) this.cleanupRoutes();
          ConduitGrpcSdk.Logger.warn(`Took the registration of ${url} from the state`);
        } else if (action === 'restore') {
          // The state went back (a failover lost its last write, a backup was restored):
          // what this core holds is newer than the entry, and the module may not
          // register it again unasked. Written back where the entry still is as
          // read (cores holding the same copy write it once), and the modules are asked.
          unsettled.add(url);
          ConduitGrpcSdk.Logger.warn(
            `The shared state of ${url} went back, restoring it from the routes held`,
          );
          this.updateState(held, url, urlToModule.get(url), this.declaredOfUrl(url), {
            restore: true,
            expect: entryToken(entry),
          });
          this.replayRequester.request();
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
    // after the decisions: the token seen is what rollbacks are measured against
    this._registry.sawState(entries, Object.keys(this._grpcRoutes), unsettled);
    // the snapshot is current for the decisions above; chains are written from the rows
    // a read of the stored rows that hangs does not hold the repair: no copy, no chains
    const fresh = await this.writeBounded(() => Promise.resolve(refreshed)).catch(
      () => false,
    );
    await this.reconcileChains(state, fresh as boolean);
  }

  /**
   * The chain each held route serves according to its declared chain and the stored
   * patches. `forState` leaves the rows of middlewares this core has not registered in:
   * the shared chain is the same on every core, what a core serves is not.
   */
  private expectedChains(forState: boolean) {
    // by url: two modules may register the same action and path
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
          .set(
            key,
            effectiveChain(
              declared,
              forState
                ? rows
                : rows.filter(row => this._router.hasMiddleware(row.middleware)),
              this._storedChains.get(key),
            ),
          );
      }
    }
    return expected;
  }

  private async reconcileChains(state: unknown, refreshed: boolean) {
    // a copy of the stored rows that could not be read now may predate a patch of another
    // core: chains are corrected from a fresh one only
    if (this._patchesInFlight > 0 || !refreshed) return;
    const served = this.expectedChains(false);
    if (served.size === 0) return;
    // memory: a chain recovered from a stale entry, or left by a lost bus message
    for (const [url, routes] of Object.entries(this._grpcRoutes)) {
      for (const route of routes) {
        const options = route.options;
        if (route.isMiddleware || !options?.path || !options.action) continue;
        const chain = served.get(url)?.get(routeKey(options.action, options.path));
        if (!chain || isDeepStrictEqual(options.middlewares ?? [], chain)) continue;
        try {
          ConduitGrpcSdk.Logger.warn(
            `Chain of ${options.action} ${options.path} corrected to what its module declared and the stored patches give`,
          );
          this.setGrpcRouteMiddleware(url, routes.indexOf(route), chain);
          this._router.patchRouteMiddlewares({
            path: options.path,
            action: options.action as ConduitRouteActions,
            middlewares: chain,
          });
        } catch (err) {
          // one route's failure must not keep the others from being corrected
          ConduitGrpcSdk.Logger.error(err as Error);
        }
      }
    }
    // state: the same, once, under the lock, from the entry as read there and only where
    // it still differs; only an entry that is this core's registration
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

  /**
   * The chains of state entries that are not what their registration and the stored
   * patches give, for the entries that are this core's registration (the entry confirms
   * the declared chain, has the generation held, and no other content).
   */
  private staleStateByUrl(state: unknown) {
    const byUrl = new Map<string, StateChain[]>();
    const expected = this.expectedChains(true);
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

  /**
   * Anti-entropy of `state.routes`, the mirror of the config schema repair: Redis can
   * lose the routes core holds in memory for modules that are still registered (and
   * modules only announce them again after a rollout or restart). Writes back what is
   * missing, under the state lock and re-checked inside it. Never replaces an entry.
   */
  repairRoutesInState(snapshot: unknown, refreshed: boolean | Promise<boolean> = true) {
    if (this.stopped || this.routeRepairRunning) return;
    this.routeRepairRunning = true;
    // Registrations after this point make the state read below stale for their url. The
    // listener's snapshot was read before the sync's own writes: it is read again.
    const mark = this._registry.mark();
    this.readStateFresh(snapshot)
      .then(async state => {
        if (state === undefined) return;
        // missing entries first: they do not wait for a read of the stored rows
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

  /**
   * The state as it is now, within the write bound. Without a state client the snapshot
   * given is used; a read that fails or does not parse leaves nothing to decide on.
   */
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
    const urlToModule = new Map<string, string>();
    for (const [moduleName, url] of this._moduleUrls) urlToModule.set(url, moduleName);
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
          // numbered like any other write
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
      // the copy written back is the first to arrive, not necessarily the module's newest
      this.replayRequester.request();
    }
  }

  private async highAvailability() {
    // Subscribe first so a registration published during recovery is not lost.
    this.grpcSdk.bus!.subscribe('admin', (message: string) => {
      this.applyAdminBusMessage(message);
    });
    // Only names the route: every core reads the rows itself, the database stays the
    // source of truth. A lost message is repaired by the periodic refresh.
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

  /**
   * Rebuild admin routes from Redis the way the router rebuilds client routes.
   * Already-running modules do not call registerAdminRoute again when core restarts.
   */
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
      try {
        this.internalRegisterRoute(
          entry.routes,
          entry.url,
          entry.moduleName,
          true,
          entry.declared,
          entryToken(entry),
        );
        this.hasAppliedMiddleware = this.hasAppliedMiddleware.filter(
          key => key !== entry.url,
        );
      } catch (err) {
        ConduitGrpcSdk.Logger.error(err as Error);
      }
    }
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
    // always taken as sent: the shared state arbitrates, and puts right a message that
    // arrived out of order within one anti-entropy run
    try {
      // as sent; the follow-up run reads the stored rows again (the sender's write has
      // landed by then) and patches what an older sender did not
      const plan = this.internalRegisterRoute(
        parsed.entry.routes,
        parsed.entry.url,
        parsed.entry.moduleName,
        true,
        parsed.entry.declared,
        readGeneration(parsed.entry.generation) ?? 'unnumbered',
      );
      this.hasAppliedMiddleware = this.hasAppliedMiddleware.filter(
        key => key !== parsed.entry!.url,
      );
      if (this.databaseHandled) this.scheduleMiddlewareApply(BUS_APPLY_DELAY_MS);
      if (!plan.changed) return;
    } catch (err) {
      ConduitGrpcSdk.Logger.error(err as Error);
    }
    this.cleanupRoutes();
  }

  /**
   * Writes a registration to the shared state and tells the other cores. The registration
   * that reaches the state's lock last is the one stored. A write that fails or times out
   * leaves the registration pending (served as sent): the anti-entropy run retries it
   * with `expect`, a compare-and-swap on the token of the entry the module registered on,
   * so that it never undoes a later registration. The modifier does nothing once the
   * write's bound has passed: a write that timed out does not land later.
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
          const entries = adminRoutesFromState(existingState);
          const stored = entries.find(e => e.url === url);
          // the first look is what the registration was made on: a retry sees an entry
          // that may have moved since, which is what it is compared against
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
          // decided under the lock: a write that is refused but never reports back (the
          // bound passed) must not leave the registration pending on a moved entry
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
          // someone registered after this registration: the state is taken next run
          if (origin.token !== undefined) this._registry.abandon(url, origin.token);
          return;
        }
        const token = result.generation ?? 'unnumbered';
        if (origin.token !== undefined) this._registry.settled(url, origin.token, token);
        else if (origin.restore) this._registry.written(url, token);
        if (result.changed) {
          this.publishAdminRouteData(routes, url, moduleName, declared, token);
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
    // the entry's change token; a core that takes the message has seen it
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
    // Models are already registered/migrated by ConfigManager
    // Only handle admin-specific database operations
    this.scheduleMiddlewareApply();
    this.databaseHandled = true;
    // Recovery and bus routes are taken as stored; the copy is for the registrations of
    // modules that arrive from now on, which are patched from it before they are served.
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
    // false: re-applying what is already stored, which must not be stored again
    persist = true,
  ) {
    /* When moduleUrl is missing, the function is triggered by the admin patchRouteMiddlewares endpoint handler
     moduleUrl is used for permission checks when removing a middleware that belongs to another module from a route */
    if (!moduleUrl) {
      moduleUrl = await this.grpcSdk.config.getModuleUrlByName('core').then(r => r.url);
    }
    // the removals and orders of earlier patches are part of what this patch builds on
    if (persist && (!this._storedMiddleware || !this._storedChains)) {
      await this.refreshStoredMiddleware();
    }
    const { url, routeIndex } = this.findGrpcRoute(path, action);
    if (persist) {
      return this.storeAndApplyPatch(path, action, middlewares, moduleUrl!);
    }
    const route = this.getGrpcRoute(url, routeIndex)!;
    // Re-applying what is stored: removals of the stored record are not a caller's
    // request, only what is injected has to be registered.
    this.assertRegistered(
      middlewares.filter(m => !(route.options!.middlewares ?? []).includes(m)),
    );
    // State first: when it fails nothing was patched in memory, so this core never
    // serves a middleware chain the caller was told failed
    await this.writeBounded(live =>
      this.updateStateForMiddlewarePatch(middlewares, path, action, live),
    );
    // The chain was built before that await. A refresh may have changed the stored rows
    // (and re-applied the route in memory) meanwhile: it is built again from what is
    // held now, so that a middleware removed meanwhile is not put back.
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
   * A caller's patch. The decision (own removals, permissions, rows and record to write)
   * is made inside the transaction on the rows and record as stored, never on this
   * replica's copy: a lost bus message or a patch from another replica may have made it
   * stale, and writing a record from it would undo that patch. Memory (the route, the
   * copy) follows only what was written, after the commit, in one synchronous step.
   */
  private async storeAndApplyPatch(
    path: string,
    action: string,
    middlewares: string[],
    moduleUrl: string,
  ) {
    const key = routeKey(action, path);
    // a refresh that read the rows before this write must not undo the copy and the chain
    this._patchesInFlight++;
    this._patchEpoch++;
    let failure: unknown;
    let patchResult!: { patched: string[]; kept: string[] };
    try {
      const plan = await this.storeMiddlewarePatch(path, action, middlewares, moduleUrl);
      patchResult = plan;
      // nothing awaits from here to the end of the block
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
      // After the commit and bounded. When it fails the patch stays stored and served:
      // a replica that recovers from the state applies the stored rows, and the others
      // read them on the announcement below.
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
    // after the commit, so that a replica that reads the rows on this message sees them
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
   * The state write of a patch, given up on after STATE_WRITE_BOUND_MS: with Redis down
   * its client queues the command without a timeout. The write stays queued and lands
   * when Redis is back, possibly after a newer one: it is the chain the patch stored, so
   * the state can be left behind for a moment, and `reconcileChains` rewrites it from
   * the declared chain and the stored patches on the next anti-entropy run.
   */
  private writeStateBounded(chain: string[], path: string, action: string) {
    return this.writeBounded(live =>
      this.updateStateForMiddlewarePatch(chain, path, action, live),
    );
  }

  /**
   * Gives a state write STATE_WRITE_BOUND_MS. `live` says whether the bound is still
   * ahead: a modifier that runs after it (the command was queued while Redis was down)
   * must change nothing, see unlessExpired.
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

  /** The declared chains of the routes held for a url, as this core knows them. */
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
   * Without transactions (standalone MongoDB) a failed patch may have written part of
   * itself; with them nothing was written. Either way the database is the truth: it is
   * read again (single flight) and memory, then the state, follow it.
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
      // the periodic refresh repeats this
      ConduitGrpcSdk.Logger.log(
        `Could not re-read the stored middleware of ${action} ${path}: ${(err as Error)?.message}`,
      );
    }
  }

  /**
   * The chain of a re-applied route once its state write is done: built again from the
   * chain and the stored rows held now, and written again while that differs from what
   * was written. Nothing awaits between its return and the caller setting memory.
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
        // as for the first chain: a middleware that is not registered fails the run
        this.assertRegistered(latest.filter(name => !held.includes(name)));
        await this.updateStateForMiddlewarePatch(latest, path, action);
        written = latest;
      } catch (err) {
        await this.updateStateForMiddlewarePatch(held, path, action).catch(() => {});
        throw err;
      }
    }
    // the rows kept changing under the state writes: the next run settles it
    await this.updateStateForMiddlewarePatch(
      this.getGrpcRoute(url, routeIndex)!.options!.middlewares ?? [],
      path,
      action,
    ).catch(() => {});
    throw new Error(`Stored middleware of ${action} ${path} changed while applying it`);
  }

  /**
   * Reads, decides and writes in one transaction. Permission checks and the registration
   * check run before the first write; the writes are ordered so that a failure part-way
   * (no transaction on standalone MongoDB) never leaves less enforcement than the old
   * chain and the patch have in common, see `patchWrites`. The shared state is
   * not touched here: a Redis outage must not hold a database transaction open (its
   * client queues commands without a timeout), see `writeStateBounded`.
   */
  private async storeMiddlewarePatch(
    path: string,
    action: string,
    middlewares: string[],
    moduleUrl: string,
  ) {
    const key = routeKey(action, path);
    // read again here, on the database's side of any await: the copy and the route may
    // have been replaced by a refresh while an earlier step was waiting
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
        isRegistered: name => this._router.hasMiddleware(name),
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
      // Two first patches racing on a database without transactions can each create a
      // record: the one every replica resolves to is what is served, whatever this
      // plan wrote. The caller is told that chain, not the one it asked for.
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
      // judged on everything stored, not on what this core serves: a row of a module
      // that is not registered here is no race
      const written = effectiveChain(plan.base, plan.rows, plan.chain ?? undefined);
      if (isDeepStrictEqual(effectiveChain(plan.base, rowsAfter, recordAfter), written)) {
        return plan;
      }
      const settled = effectiveChain(
        plan.base,
        rowsAfter.filter(row => this._router.hasMiddleware(row.middleware)),
        recordAfter,
      );
      ConduitGrpcSdk.Logger.warn(
        `Middleware patch of ${action} ${path} raced another one: the stored chain is served`,
      );
      return { ...plan, patched: settled, rows: rowsAfter, chain: recordAfter ?? null };
    });
  }

  /** A middleware nobody provides would make the route answer 500: the patch fails instead. */
  private assertRegistered(names: string[]) {
    for (const name of names) {
      if (!this._router.hasMiddleware(name)) {
        throw new GrpcError(status.NOT_FOUND, 'Middleware not registered');
      }
    }
  }

  /** Shutdown: the stored-middleware refresh (it writes to the database) no longer runs. */
  stopBackground() {
    this.stopped = true;
    if (this._refreshTimeout) {
      clearTimeout(this._refreshTimeout);
      this._refreshTimeout = null;
    }
  }

  /**
   * Shutdown: stops accepting HTTP connections, lets in-flight requests finish within
   * `budgetMs`, then destroys what is left. The realtime (socket.io) server is closed
   * with its Redis adapter connection: its connections are long-lived by nature.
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
      // async: a try/catch around the call would not see its rejection
      this.applyStoredMiddleware().catch(err =>
        ConduitGrpcSdk.Logger.error(err as Error),
      );
    }, delayMs);
    this._refreshTimeout.unref();
  }

  private readonly _skippedMiddlewareWarned = new Set<string>();

  private warnSkippedMiddleware(name: string) {
    if (this._skippedMiddlewareWarned.has(name)) return;
    this._skippedMiddlewareWarned.add(name);
    ConduitGrpcSdk.Logger.warn(
      `Stored middleware "${name}" is not registered: left out of re-registered admin routes until it is`,
    );
  }

  /** Keeps the copy close to the database; called with the periodic state sync. */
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

  /**
   * Reads the rows and re-applies every route whose stored chain was added, changed or
   * removed since the previous copy, whether it was applied before or not. Nothing is
   * written or logged when nothing changed.
   */
  private refreshStoredMiddleware() {
    return this._refreshFlight();
  }

  // One read at a time, and a request made during one is answered by a read that starts
  // after it: reads answering out of order would put an older copy over a newer one.
  private readonly _refreshFlight = createSingleFlight(() => this.readStoredMiddleware());

  private async readStoredMiddleware() {
    const epoch = this._patchEpoch;
    const rows = await AdminMiddleware.getInstance().findMany({});
    const chainRecords = await AdminMiddlewareChain.getInstance().findMany({});
    // a patch of this core was written meanwhile: these rows may predate it
    if (
      this._storedMiddleware &&
      (this._patchesInFlight > 0 || epoch !== this._patchEpoch)
    ) {
      // not a refresh: the copy stays as it was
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
      const isRegistered = (name: string) => this._router.hasMiddleware(name);
      const chain = reappliedChain(
        this.getGrpcRoute(url, routeIndex).options!.middlewares,
        previous,
        next,
        isRegistered,
        { previous: previousChain, next: nextChain },
        this._registeredBase.get(key),
      );
      // Rows left out for a middleware that is not registered yet are for the apply run;
      // the registration of that middleware schedules it again.
      if (unregisteredStored(next, isRegistered).length > 0) {
        this.hasAppliedMiddleware = this.hasAppliedMiddleware.filter(k => k !== url);
        if (this.databaseHandled) this.scheduleMiddlewareApply();
      }
      if (!chain) return;
      // memory only: the sender wrote the shared state, and the database rows are the truth
      this.setGrpcRouteMiddleware(url, routeIndex, chain);
      this._router.patchRouteMiddlewares({
        path,
        action: action as ConduitRouteActions,
        middlewares: chain,
      });
      ConduitGrpcSdk.Logger.log(`Stored middleware of ${action} ${path} re-applied`);
    } catch (err) {
      // not registered here (yet): its registration reads the copy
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
      let keyApplied = true;
      for (const r of this._grpcRoutes[key] ?? []) {
        if (r.isMiddleware) {
          continue;
        }
        const { path, action, middlewares } = r.options!;
        if (!path || !action) continue;
        const stored = this._storedMiddleware?.get(routeKey(action, path));
        const record = this._storedChains?.get(routeKey(action, path));
        // With the declared chain known the route is checked even when nothing is stored:
        // a chain recovered from a stale state entry is corrected here
        if (
          (!stored || stored.length === 0) &&
          !record &&
          !this._registeredBase.has(routeKey(action, path))
        ) {
          continue;
        }
        // a copy: the chain in use is only replaced once the patch went through
        const chain = effectiveChain(
          this._registeredBase.get(routeKey(action, path)) ?? middlewares,
          stored,
          record,
        );
        if (isDeepStrictEqual(chain, middlewares ?? [])) {
          continue;
        }
        try {
          await this._patchRouteMiddlewares(path, action, chain, undefined, false);
        } catch (err) {
          keyApplied = false;
          ConduitGrpcSdk.Logger.warn(
            `Applying stored middleware to ${action} ${path} failed: ${(err as Error)?.message}`,
          );
        }
      }
      // a failed patch leaves the url unmarked: a later registration retries it
      if (keyApplied) this.hasAppliedMiddleware.push(key);
    }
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
          // only into the entry of the registration this core holds for the route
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

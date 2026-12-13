import { NextFunction, Response } from 'express';
import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  DatabaseProvider,
  GrpcCallback,
  GrpcError,
  GrpcRequest,
  HealthCheckStatus,
  Indexable,
} from '@conduitplatform/grpc-sdk';
import { status } from '@grpc/grpc-js';
import path from 'path';
import { isDeepStrictEqual } from 'node:util';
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
import { isNaN } from 'lodash-es';
import AppConfigSchema, { Config } from './config/index.js';
import * as models from './models/index.js';
import { AppMiddleware, AppMiddlewareChain } from './models/index.js';
import { getSwaggerMetadata } from './hermes/index.js';
import { runMigrations } from './migrations/index.js';
import SecurityModule from './security/index.js';
import { AdminHandlers } from './admin/index.js';
import {
  PatchAppRouteMiddlewaresRequest,
  RegisterConduitRouteRequest,
  RegisterConduitRouteRequest_PathDefinition,
  SocketData,
} from './protoTypes/router.js';
import * as adminRoutes from './admin/routes/index.js';
import metricsSchema from './metrics/index.js';
import {
  AccessTokenVerifier,
  ConfigController,
  grpcCallbackError,
  ManagedModule,
  ModuleError,
} from '@conduitplatform/module-tools';
import { errors } from './errors.js';
import {
  createAuthModeToggle,
  createSocketRecoveryCheck,
  jwtAuthenticate,
  throttledLogger,
} from './security/jwtAuthMiddleware.logic.js';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  addMissingRoutes,
  parseRouterState,
  type RouterState,
  stateEntriesMissingFromMemory,
  upsertRouteEntry,
  urlsMissingFromState,
} from './routeStateSync.logic.js';
import {
  applyStateChains,
  changedStoredKeys,
  effectiveChain,
  AnnounceLimiter,
  entryToken,
  readGeneration,
  type EntryToken,
  chainIntoEntry,
  RouteRegistry,
  unlessExpired,
  staleStateChains,
  type StateChain,
  declaredFromRoutes,
  type DeclaredChains,
  indexStoredChains,
  normalizeDeclared,
  indexStoredMiddleware,
  parseMiddlewarePatchedEvent,
  patchWrites,
  planMiddlewarePatch,
  reappliedChain,
  planRegistration,
  planTrustedRegistration,
  RegistrationPlan,
  routeKey,
  sameRoutes,
  StoredChain,
  StoredChainIndex,
  StoredMiddleware,
  StoredPatchIndex,
  unregisteredStored,
} from './middlewarePatch.logic.js';
import { createSingleFlight } from './singleFlight.js';
import { socketSettingsFromConfig } from './config/socketSettings.js';
import {
  createEventRelayPusher,
  createEventsSocket,
  EventRelayManager,
} from './event-relays/index.js';

// Within the shutdown hook budget (at least a third of SHUTDOWN_TIMEOUT_MS, 5s by default).
const HTTP_CLOSE_TIMEOUT_MS = 4000;

const DEFAULT_STATE_SYNC_INTERVAL_MS = 30000;
const MIDDLEWARE_APPLY_RETRY_MS = 15000;
const MIDDLEWARE_APPLY_MAX_RETRIES = 20;
// after routes arrive by bus: the sender's database write has landed by then
const BUS_APPLY_DELAY_MS = 3000;
const STATE_WRITE_BOUND_MS = 5000;
export const MIDDLEWARE_PATCHED_EVENT = 'router:middleware-patched';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export default class ConduitDefaultRouter extends ManagedModule<Config> {
  configSchema = AppConfigSchema;
  service = {
    protoPath: path.resolve(__dirname, 'router.proto'),
    protoDescription: 'router.Router',
    functions: {
      registerConduitRoute: this.registerGrpcRoute.bind(this),
      socketPush: this.socketPush.bind(this),
      patchRouteMiddlewares: this.patchRouteMiddlewares.bind(this),
    },
  };
  protected metricsSchema = metricsSchema;
  private _internalRouter: ConduitRoutingController;
  private _unsubscribeAuthMode?: () => void;
  private _security: SecurityModule;
  private adminRouter: AdminHandlers;
  private readonly _routes: string[];
  private readonly _globalMiddlewares: string[];
  private readonly _socketGlobalMiddlewareHandlers: ((
    req: ConduitRequest,
    res: Response,
    next: NextFunction,
  ) => void)[];
  private _grpcRoutes: {
    [field: string]: RouteT[];
  } = {};
  private _sdkRoutes: { path: string; action: string }[] = [];
  private database: DatabaseProvider;
  private hasAppliedMiddleware: string[] = [];
  // In-memory copy of the AppMiddleware rows, so that (re)registered routes get their
  // stored patches before they are served. Null until the first successful read.
  private _storedMiddleware: StoredPatchIndex | null = null;
  // The same for the removals and orders of patches (AppMiddlewareChain), read together.
  private _storedChains: StoredChainIndex | null = null;
  // What is known about the registrations this replica holds: the chain each route was
  // registered with (before stored patches), which came from the module's own
  // registration here, the registrations whose state write is pending. See RouteRegistry.
  private _registry = new RouteRegistry(url => {
    // the module was told this registration succeeded, and it is gone: ask for it again
    ConduitGrpcSdk.Logger.warn(
      `The registration of ${url} made here was replaced before it reached the shared state`,
    );
    this.requestAnnounce();
  });
  private _announce = new AnnounceLimiter(this.stateSyncIntervalMs());
  // whether the last read of the stored rows replaced the copy (not skipped for a patch)
  private _refreshApplied = false;
  private get _registeredBase() {
    return this._registry.base;
  }
  private _refreshTimeout: NodeJS.Timeout | null = null;
  private _middlewareRetries = 0;
  private _stateSyncTimer: NodeJS.Timeout | null = null;
  private _stateSyncStopped = false;
  private _startAnnounced = false;
  private _haInitialized = false;
  private eventRelayManager: EventRelayManager;
  private eventsSocket?: ConduitSocket;
  private socketsPreviouslyStopped = false;
  private securityMiddlewareInitialized = false;

  constructor(peerManifestRoot?: string) {
    super('router', peerManifestRoot);
    this.updateHealth(HealthCheckStatus.UNKNOWN, true);
    this._routes = [];
    this._globalMiddlewares = [];
    this._socketGlobalMiddlewareHandlers = [];
  }

  async onServerStart() {
    await this.awaitPeersFromManifest();
    this.database = this.grpcSdk.databaseProvider!;
    await this.registerSchemas();
    await runMigrations(this.grpcSdk);
    this._internalRouter = new ConduitRoutingController(
      this.getHttpPort()!,
      this.getSocketPort()!,
      '',
      this.grpcSdk,
      1000,
      getSwaggerMetadata,
      { registeredRoutes: { name: 'client_routes_total' } },
    );
    this.registerGlobalMiddleware(
      'conduitRequestMiddleware',
      (req: ConduitRequest, res: Response, next: NextFunction) => {
        req['conduit'] = {};
        next();
      },
      true,
    );
    await this.setupJwtAuthentication();
  }

  private async setupJwtAuthentication() {
    const throttled = throttledLogger(ConduitGrpcSdk.Logger);
    const registry = this.grpcSdk.sessionRegistry;
    const verifier = AccessTokenVerifier.getInstance(this.grpcSdk);
    const deps = { verifier, registry, logger: throttled };
    this._internalRouter.setSocketRecoveryCheck(
      createSocketRecoveryCheck(registry, throttled),
    );
    const apply = createAuthModeToggle(
      this._internalRouter,
      params => jwtAuthenticate(deps, params),
      ConduitGrpcSdk.Logger,
    );
    this._unsubscribeAuthMode?.();
    this._unsubscribeAuthMode = verifier.onChange(apply);
    await verifier.start();
    apply(verifier.state);
  }

  async onRegister() {
    this.eventRelayManager = new EventRelayManager(
      this.grpcSdk,
      createEventRelayPusher(data => this._internalRouter.socketPush(data)),
      {
        getLocalRoomUserIds: (room: string) =>
          this._internalRouter.getLocalRoomUserIds('/events/', room),
        getLocalRoomsWithPrefix: (prefix: string) =>
          this._internalRouter.getLocalRoomsWithPrefix('/events/', prefix),
      },
    );
    this.adminRouter = new AdminHandlers(
      this.grpcServer,
      this.grpcSdk,
      this,
      this.eventRelayManager,
    );
    this._security = new SecurityModule(this.grpcSdk, this);
  }

  async preConfig(config: Config) {
    if (config.hostUrl === '') {
      config.hostUrl =
        process.env.__DEFAULT_HOST_URL ??
        `http://localhost:${process.env['CLIENT_HTTP_PORT'] ?? '3000'}`;
    }
    return config;
  }

  async onConfig() {
    const config = ConfigController.getInstance().config;
    const shouldRebindSocketGlobals =
      config.transports.sockets &&
      this.socketsPreviouslyStopped &&
      this.securityMiddlewareInitialized;
    let atLeastOne = false;
    if (config.transports.graphql) {
      this._internalRouter.initGraphQL();
      atLeastOne = true;
    } else {
      this._internalRouter.stopGraphQL();
    }
    if (config.transports.rest) {
      this._internalRouter.initRest();
      atLeastOne = true;
    } else {
      this._internalRouter.stopRest();
    }
    if (config.transports.sockets) {
      this._internalRouter.setSocketSettings(socketSettingsFromConfig(config));
      this._internalRouter.initSockets();
      await this.eventRelayManager.start();
      atLeastOne = true;
    } else {
      await this.eventRelayManager?.stop();
      this._internalRouter.stopSockets();
      this.socketsPreviouslyStopped = true;
    }

    if (atLeastOne && !this.securityMiddlewareInitialized) {
      this._security.setupMiddlewares();
      this.securityMiddlewareInitialized = true;
    }
    if (config.transports.sockets) {
      if (shouldRebindSocketGlobals) {
        this.rebindSocketGlobalMiddlewares();
      }
      this.socketsPreviouslyStopped = false;
      this.registerEventsNamespace();
    }
    if (!this._sdkRoutes.some(r => r.path === '/ready')) {
      this.registerRoute(adminRoutes.getReadyRoute());
    }
    await this.highAvailability();
    this.updateHealth(HealthCheckStatus.SERVING);
    if (!this._startAnnounced) {
      this._startAnnounced = true;
      // recovery is done and registrations are accepted: modules replay their routes
      this.announceStarted();
    }
  }

  /**
   * Modules cannot see a restart of the router when a new replica is ready before the
   * old one stops. A fresh id per publish lets listeners tell announcements apart.
   */
  private announceStarted() {
    try {
      const result: unknown = this.grpcSdk.bus?.publish('router:started', randomUUID());
      Promise.resolve(result).catch(err =>
        ConduitGrpcSdk.Logger.warn(`Failed to announce router start: ${err}`),
      );
    } catch (err) {
      ConduitGrpcSdk.Logger.warn(`Failed to announce router start: ${err}`);
    }
  }

  /**
   * Asks the modules to register again, when this replica cannot tell which copy of a
   * registration is the newer: they know. At most once per sync interval, and a request
   * made in between is made at the end of the next sync.
   */
  private requestAnnounce() {
    if (this._announce.request(Date.now())) this.announceStarted();
  }

  private stateSyncIntervalMs() {
    const value = parseInt(process.env.ROUTER_STATE_SYNC_INTERVAL_MS ?? '', 10);
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_STATE_SYNC_INTERVAL_MS;
  }

  private scheduleStateSync() {
    if (this._stateSyncStopped) return;
    // re-armed after each run so that runs never overlap
    this._stateSyncTimer = setTimeout(() => {
      // another replica may have patched routes since: keep the copy close to the database
      this.refreshStoredMiddleware()
        .then(
          () => this._refreshApplied,
          err => {
            ConduitGrpcSdk.Logger.warn(
              `Refreshing stored middleware failed: ${(err as Error)?.message}`,
            );
            return false;
          },
        )
        // chains in the state are only written from a copy of the stored rows that was
        // just read: one that could not be is the reason not to
        .then(refreshed => this.syncRoutesToState(refreshed))
        .catch(err =>
          ConduitGrpcSdk.Logger.warn(`Routes state anti-entropy failed: ${err}`),
        )
        .finally(() => {
          // a request made within the interval of the last announcement is made now
          if (this._announce.flush(Date.now())) this.announceStarted();
          this.scheduleStateSync();
        });
    }, this.stateSyncIntervalMs());
    this._stateSyncTimer.unref();
  }

  private stopStateSync() {
    this._stateSyncStopped = true;
    if (this._stateSyncTimer) clearTimeout(this._stateSyncTimer);
    this._stateSyncTimer = null;
    if (this._refreshTimeout) clearTimeout(this._refreshTimeout);
    this._refreshTimeout = null;
  }

  private async registeredModuleUrls() {
    const urls = new Set<string>();
    for (const m of await this.grpcSdk.config.moduleList()) {
      if (m?.url) urls.add(m.url);
    }
    // core registers its routes here too, but is not part of the module list
    try {
      const core = await this.grpcSdk.config.getModuleUrlByName('core');
      if (core?.url) urls.add(core.url);
    } catch {
      // only core's own routes are skipped this round
    }
    return urls;
  }

  /**
   * Recovery only ever reads the state. When Redis lost it (or an entry), a router that
   * starts later would come up without those routes, and modules that never saw a
   * rising edge would not register them again.
   */
  private async syncRoutesToState(refreshed = true) {
    // Registrations that happen while this run awaits (the state read, the module urls
    // from core) make what was read stale for their url: it is neither taken nor written
    const mark = this._registry.mark();
    const raw = await this.grpcSdk.state!.getState();
    const stateRaw = parseRouterState(raw);
    const registered = await this.registeredModuleUrls();
    // state -> memory: a bus message of another replica's registration may have been lost
    for (const entry of stateEntriesMissingFromMemory(
      stateRaw,
      this._grpcRoutes,
      registered,
    )) {
      try {
        this.internalRegisterRoute(
          entry.routes as RouteT[],
          entry.url,
          undefined,
          true,
          normalizeDeclared(entry.declared),
          entryToken(entry),
        );
        this.hasAppliedMiddleware = this.hasAppliedMiddleware.filter(
          key => key !== entry.url,
        );
        this.scheduleMiddlewareApply(false, BUS_APPLY_DELAY_MS);
        ConduitGrpcSdk.Logger.warn(`Took routes of ${entry.url} from the shared state`);
      } catch (err) {
        ConduitGrpcSdk.Logger.error(err as Error);
      }
    }
    await this.reconcileHeldRoutes(stateRaw, refreshed, mark, registered);
    const held = this._grpcRoutes;
    if (Object.keys(held).length === 0) return;
    if (urlsMissingFromState(held, stateRaw, registered).length === 0) return;
    let added: string[] = [];
    let generations: Record<string, number> = {};
    await this.writeBounded(live =>
      this.grpcSdk.state!.modifyState(
        unlessExpired(live, async (existing: Indexable) => {
          // re-checked under the lock: an entry written meanwhile is never replaced
          const result = addMissingRoutes(
            existing ?? {},
            this._grpcRoutes,
            registered,
            url => this.declaredOfUrl(url),
          );
          added = result.added;
          generations = result.generations;
          return result.state;
        }),
      ),
    );
    for (const url of added) {
      this._registry.written(url, generations[url] ?? 'unnumbered');
    }
    if (added.length === 0) return;
    ConduitGrpcSdk.Logger.warn(
      `Wrote ${added.length} route entries missing from the shared state back: ${added.join(', ')}`,
    );
    // The state lost entries (Redis lost data, or was restored from a backup): the copy
    // written back is the first one to arrive, not necessarily the module's newest. The
    // modules know which is, and register again.
    this.requestAnnounce();
  }

  /**
   * Anti-entropy for the routes this replica holds, against the shared state. The state
   * is the arbiter, replicas hold no ordering of their own (see reconcileAction):
   *  - an entry that differs from what is held (routes apart from chains, or declared
   *    chains) is taken; a missing one is written back by the first replica that finds it
   *  - a registration of the module whose state write did not succeed is pending: it is
   *    written (compare-and-swap) while the state is as it was when the module
   *    registered, dropped for the state's entry when someone registered after it
   * Only pending registrations and missing entries are ever written, so two replicas
   * cannot undo each other, and a bus message taken out of order is put right here.
   * `refreshed`: the copy of the stored rows was just read, see reconcileChains.
   */
  private async reconcileHeldRoutes(
    stateRaw: RouterState | null,
    refreshed = true,
    mark: ReadonlyMap<string, number> = this._registry.mark(),
    registered?: ReadonlySet<string>,
  ) {
    // urls whose seen token must not be overwritten by this read
    const unsettled = new Set<string>();
    const entries = Array.isArray(stateRaw?.routes) ? stateRaw!.routes! : [];
    for (const entry of entries) {
      if (!entry || typeof entry.url !== 'string' || !this._grpcRoutes[entry.url])
        continue;
      const url = entry.url;
      // read before a registration of this url, or for a url its module left
      if (this._registry.moved(mark, url) || (registered && !registered.has(url))) {
        unsettled.add(url);
        continue;
      }
      try {
        const shared = normalizeDeclared(entry.declared);
        const held = this._grpcRoutes[url];
        const differs = this._registry.entryDiffers(
          held,
          { routes: entry.routes, declared: shared },
          sameRoutes,
        );
        const action = this._registry.reconcile(url, entryToken(entry), differs);
        if (action === 'take' && Array.isArray(entry.routes)) {
          this.internalRegisterRoute(
            entry.routes as RouteT[],
            url,
            undefined,
            true,
            shared,
            entryToken(entry),
          );
          this.hasAppliedMiddleware = this.hasAppliedMiddleware.filter(
            key => key !== url,
          );
          this.scheduleMiddlewareApply(false, BUS_APPLY_DELAY_MS);
          ConduitGrpcSdk.Logger.warn(
            `Took the registration of ${url} from the shared state`,
          );
        } else if (action === 'restore') {
          // The state went back (a failover lost its last write, a backup was restored):
          // what this replica holds is newer than the entry, and the module may not
          // register again. Written back where the entry still is as read (replicas
          // holding the same copy write it once), and the modules are asked.
          unsettled.add(url);
          ConduitGrpcSdk.Logger.warn(
            `The shared state of ${url} went back, restoring it from the routes held`,
          );
          this.updateState(
            held as unknown as RegisterConduitRouteRequest_PathDefinition[],
            url,
            this.declaredOfUrl(url),
            { restore: true, expect: entryToken(entry) },
          );
          this.requestAnnounce();
        } else if (action === 'clear') {
          this._registry.cleared(url, entryToken(entry));
        } else if (action === 'retry') {
          this.updateState(
            held as unknown as RegisterConduitRouteRequest_PathDefinition[],
            url,
            this.declaredOfUrl(url),
            {
              token: this._registry.tokenOf(url),
              expect: this._registry.pendingOn(url),
            },
          );
        }
      } catch (err) {
        ConduitGrpcSdk.Logger.error(err as Error);
      }
    }
    // after the decisions: the token seen is what rollbacks are measured against
    this._registry.sawState(entries, Object.keys(this._grpcRoutes), unsettled);
    // a pending registration whose entry is gone is written like any missing entry
    await this.reconcileChains(stateRaw, refreshed);
  }

  /**
   * The chain each held route serves according to its declared chain and the stored
   * patches. `forState` leaves the rows of middlewares this replica has not registered
   * in: the shared chain is the same on every replica, what a replica serves is not.
   */
  private expectedChains(forState: boolean) {
    const expected = new Map<string, string[]>();
    if (!this._storedMiddleware || !this._storedChains) return expected;
    for (const routes of Object.values(this._grpcRoutes)) {
      for (const route of routes) {
        const options = route.options;
        if (!options?.path || !options.action) continue;
        const key = routeKey(options.action, options.path);
        const declared = this._registeredBase.get(key);
        if (!declared) continue;
        const rows = this._storedMiddleware.get(key) ?? [];
        expected.set(
          key,
          effectiveChain(
            declared,
            forState
              ? rows
              : rows.filter(row => this._internalRouter.hasMiddleware(row.middleware)),
            this._storedChains.get(key),
          ),
        );
      }
    }
    return expected;
  }

  private async reconcileChains(stateRaw: RouterState | null, refreshed: boolean) {
    // a copy of the stored rows that could not be read now may predate a patch of another
    // replica: chains are corrected from a fresh one only
    if (this._patchesInFlight > 0 || !refreshed) return;
    const served = this.expectedChains(false);
    if (served.size === 0) return;
    // memory: a chain recovered from a stale entry, or left by a lost bus message
    for (const [url, routes] of Object.entries(this._grpcRoutes)) {
      for (const route of routes) {
        const options = route.options;
        if (!options?.path || !options.action) continue;
        const chain = served.get(routeKey(options.action, options.path));
        if (!chain || isDeepStrictEqual(options.middlewares ?? [], chain)) continue;
        try {
          ConduitGrpcSdk.Logger.warn(
            `Chain of ${options.action} ${options.path} corrected to what its module declared and the stored patches give`,
          );
          this.setGrpcRouteMiddleware(url, routes.indexOf(route), chain);
          this._internalRouter.patchRouteMiddlewares({
            path: options.path,
            action: options.action as ConduitRouteActions,
            middlewares: chain,
          });
        } catch (err) {
          // one route's failure must not keep the others, or the state sync, from running
          ConduitGrpcSdk.Logger.error(err as Error);
        }
      }
    }
    // state: the same, once, under the lock, from the entry as read there and only where
    // it still differs; only an entry that is this replica's registration
    if (this.staleStateByUrl(stateRaw).size === 0) return;
    await this.writeBounded(live =>
      this.grpcSdk.state!.modifyState(
        unlessExpired(live, async (existing: Indexable) => {
          if (this._patchesInFlight > 0) return existing ?? {};
          let next = existing ?? {};
          for (const [url, chains] of this.staleStateByUrl(existing as RouterState)) {
            next = applyStateChains(next, url, chains).state;
          }
          return next;
        }),
      ),
    );
  }

  /**
   * The chains of state entries that are not what their registration and the stored
   * patches give, for the entries that are this replica's registration (the entry
   * confirms the declared chain, has the generation held, and no other content).
   */
  private staleStateByUrl(state: RouterState | null) {
    const byUrl = new Map<string, StateChain[]>();
    const expected = this.expectedChains(true);
    if (expected.size === 0) return byUrl;
    for (const entry of state?.routes ?? []) {
      const url = entry?.url;
      if (typeof url !== 'string' || !this._grpcRoutes[url]) continue;
      const differs = this._registry.entryDiffers(
        this._grpcRoutes[url],
        { routes: entry.routes, declared: normalizeDeclared(entry.declared) },
        sameRoutes,
      );
      const ours = !!normalizeDeclared(entry.declared) && !differs;
      const stale = staleStateChains([entry], () =>
        ours ? key => expected.get(key) : undefined,
      );
      if (stale.length > 0) byUrl.set(url, stale);
    }
    return byUrl;
  }

  async highAvailability() {
    if (this._haInitialized) return;
    this._haInitialized = true;
    // Recovery and bus routes are taken as stored; the copy is for the registrations of
    // modules that arrive from now on, which are patched from it before they are served.
    await this.refreshStoredMiddleware().catch(err =>
      ConduitGrpcSdk.Logger.warn(
        `Could not load stored middleware before recovery: ${(err as Error)?.message}`,
      ),
    );
    await this.recoverFromState();
    this.grpcSdk.bus!.subscribe(
      'router',
      (message: string) => {
        const messageParsed = JSON.parse(message);
        // always taken as sent: the shared state arbitrates, and puts right a message
        // that arrived out of order within one anti-entropy run
        try {
          // as sent; the follow-up run reads the stored rows again (the sender's write
          // has landed by then) and patches what an older sender did not
          this.internalRegisterRoute(
            messageParsed.routes,
            messageParsed.url,
            undefined,
            true,
            normalizeDeclared(messageParsed.declared),
            readGeneration(messageParsed.generation) ?? 'unnumbered',
          );
          this.hasAppliedMiddleware = this.hasAppliedMiddleware.filter(
            key => key !== messageParsed.url,
          );
          this.scheduleMiddlewareApply(false, BUS_APPLY_DELAY_MS);
        } catch (err) {
          ConduitGrpcSdk.Logger.error(err as Error);
        }
      },
      'router-ha',
    );
    // Only names the route: every replica reads the rows itself, the database stays the
    // source of truth. A lost message is repaired by the periodic refresh.
    this.grpcSdk.bus!.subscribe(
      MIDDLEWARE_PATCHED_EVENT,
      (message: string) => {
        if (!parseMiddlewarePatchedEvent(message)) {
          ConduitGrpcSdk.Logger.error('Dropping malformed middleware-patched message');
          return;
        }
        this.refreshStoredMiddleware().catch(err =>
          ConduitGrpcSdk.Logger.warn(
            `Refreshing stored middleware failed: ${(err as Error)?.message}`,
          ),
        );
      },
      'router-middleware-patched',
    );
    this.scheduleMiddlewareApply();
    this.scheduleStateSync();
  }

  /**
   * Writes a registration to the shared state and tells the other replicas. The
   * registration that reaches the state's lock last is the one stored. A write that
   * fails or times out leaves the registration pending (served as sent): the
   * anti-entropy run retries it with `expect`, a compare-and-swap on the token of the
   * entry the module registered on, so that it never undoes a later registration. The
   * modifier does nothing once the write's bound has passed: a write that timed out
   * does not land later.
   */
  updateState(
    routes: RegisterConduitRouteRequest_PathDefinition[],
    url: string,
    declared?: DeclaredChains,
    origin: { token?: number; expect?: EntryToken; restore?: boolean } = {},
  ) {
    let result: ReturnType<typeof upsertRouteEntry> | undefined;
    this.writeBounded(live =>
      this.grpcSdk.state!.modifyState(
        unlessExpired(live, async (existingState: Indexable) => {
          const stored = (
            existingState?.routes as { url?: string; generation?: number }[] | undefined
          )?.find(e => e?.url === url);
          // the first look is what the registration was made on: a retry sees an entry
          // that may have moved since, which is what it is compared against
          if (origin.token !== undefined && origin.expect === undefined) {
            this._registry.observe(url, origin.token, entryToken(stored));
          }
          result = upsertRouteEntry(
            existingState,
            url,
            routes,
            sameRoutes,
            declared,
            origin.expect,
          );
          // decided under the lock: a write that is refused but never reports back (the
          // bound passed) must not leave the registration pending on a moved entry
          if (result.refused && origin.token !== undefined) {
            this._registry.abandon(url, origin.token);
          }
          return result.state;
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
        if (origin.token !== undefined)
          this._registry.settled(url, origin.token, token, result.changed);
        else if (origin.restore) this._registry.wrote(url, token);
        if (result.changed) {
          this.publishRouteData(routes, url, declared, token);
          ConduitGrpcSdk.Logger.log('Updated routes state');
        }
      })
      .catch(e => {
        console.error(e);
        ConduitGrpcSdk.Logger.error('Failed to update routes state');
      });
  }

  publishRouteData(
    routes: RegisterConduitRouteRequest_PathDefinition[],
    url: string,
    declared?: DeclaredChains,
    // the entry's change token; a replica that takes the message has seen it
    generation?: EntryToken,
  ) {
    this.grpcSdk.bus!.publish(
      'router',
      JSON.stringify({
        routes,
        url,
        declared,
        generation: typeof generation === 'number' ? generation : undefined,
      }),
    );
  }

  async initializeMetrics() {
    // 'client_routes_total' updated via Hermes
    const securityClients = await models.Client.getInstance().findMany({});
    const clientPlatforms: Map<string, number> = new Map();
    securityClients.forEach(client => {
      const currentValue = clientPlatforms.get(client.platform.toLowerCase()) ?? 0;
      clientPlatforms.set(client.platform.toLowerCase(), currentValue + 1);
    });
    clientPlatforms.forEach((clients, platformName) => {
      ConduitGrpcSdk.Metrics?.set('security_clients_total', clients, {
        platform: platformName,
      });
    });
  }

  async registerGrpcRoute(
    call: GrpcRequest<RegisterConduitRouteRequest>,
    callback: GrpcCallback<Record<string, never>>,
  ) {
    const moduleName = call.metadata!.get('module-name')[0];
    try {
      if (!call.request.routerUrl) {
        const result = await this.grpcSdk.config.getModuleUrlByName(
          call.metadata!.get('module-name')![0] as string,
        );
        if (!result) {
          return callback(grpcCallbackError(errors.ROUTE_REGISTRATION_FAILED));
        }
        call.request.routerUrl = result.url;
      }

      const plan = this.internalRegisterRoute(
        call.request.routes as RouteT[],
        call.request.routerUrl,
        moduleName as string,
      );
      // A replay of what is already served is not rebuilt, but the state is still
      // compared: it is written (and published) only when it differs, which repairs a
      // replica that missed the announcement and a state entry that was lost.
      this.updateState(
        plan.routes as unknown as RegisterConduitRouteRequest_PathDefinition[],
        call.request.routerUrl,
        declaredFromRoutes(call.request.routes as RouteT[]),
        { token: this._registry.tokenOf(call.request.routerUrl) },
      );
      if (plan.changed) {
        this.scheduleMiddlewareApply(false, plan.needsApply ? 0 : undefined);
      }
    } catch (err) {
      ConduitGrpcSdk.Logger.error(err as Error);
      return callback(grpcCallbackError(err, errors.ROUTE_REGISTRATION_FAILED));
    }

    //todo definitely missing an error handler here
    //perhaps wrong(?) we send an empty response
    callback(null, {});
  }

  internalRegisterRoute(
    incoming: RouteT[],
    url: string,
    moduleName?: string,
    // bus and state: taken as sent, see planTrustedRegistration
    trusted = false,
    // what the sender says the module declared (bus, state); absent in older entries
    declared?: DeclaredChains,
    // the change token of the entry or message the routes came with
    token?: EntryToken,
  ): RegistrationPlan<RouteT> {
    const plan = trusted
      ? planTrustedRegistration(this._grpcRoutes[url], incoming)
      : planRegistration(this._grpcRoutes[url], incoming, this._storedMiddleware, {
          isRegistered: name => this._internalRouter.hasMiddleware(name),
          onSkipped: name => this.warnSkippedMiddleware(name),
          chains: this._storedChains,
        });
    // what the module declares, not what the patches made of it: it tells a middleware
    // the module declares from one an admin injected, whose removal is its own to make
    this._registry.register({
      url,
      routes: incoming,
      trusted,
      declared,
      token,
      replaces: !sameRoutes(this._grpcRoutes[url] ?? [], incoming),
    });
    this.dropSupersededRoutes();
    if (!plan.changed) return plan;
    const routes = plan.routes;
    // the patches could not be applied to these definitions: the next run must retry the url
    if (plan.needsApply) {
      this.hasAppliedMiddleware = this.hasAppliedMiddleware.filter(key => key !== url);
    }
    const regularRoutes: RouteT[] = [];
    for (const route of routes) {
      regularRoutes.push(route as RouteT);
    }
    let processedRoutes: (ConduitRoute | ConduitMiddleware | ConduitSocket)[] = [];
    if (regularRoutes.length > 0) {
      processedRoutes = grpcToConduitRoute(
        'Router',
        {
          routes: regularRoutes as RouteT[],
          routerUrl: url,
        },
        moduleName === 'core' ? undefined : moduleName,
        this.grpcSdk.grpcToken,
      );
      this._grpcRoutes[url] = routes;
    }
    this._internalRouter.registerRoutes(processedRoutes, url);
    this.cleanupRoutes();
    return plan;
  }

  /**
   * A module that moved to another address registers the same routes there: what the
   * old address held of them is dropped, or the two would be told apart by every cycle.
   */
  private dropSupersededRoutes() {
    const superseded = this._registry.takeSuperseded();
    if (superseded.length === 0) return;
    for (const { url, keys } of superseded) {
      const routes = this._grpcRoutes[url];
      if (!routes) continue;
      const lost = new Set(keys);
      const kept = routes.filter(
        route =>
          !route.options?.path ||
          !route.options.action ||
          !lost.has(routeKey(route.options.action, route.options.path)),
      );
      if (kept.length === 0) delete this._grpcRoutes[url];
      else this._grpcRoutes[url] = kept;
      this.hasAppliedMiddleware = this.hasAppliedMiddleware.filter(key => key !== url);
    }
    // the routes themselves are replaced by the registration that follows
  }

  async socketPush(
    call: GrpcRequest<SocketData>,
    callback: GrpcCallback<Record<string, never>>,
  ) {
    try {
      const socketData: SocketPush = {
        event: call.request.event,
        data: call.request.data ? JSON.parse(call.request.data) : undefined,
        receivers: call.request.receivers,
        rooms: call.request.rooms,
        namespace: `/${call.metadata!.get('module-name')[0]}/`,
      };
      await this._internalRouter.socketPush(socketData);
    } catch (err) {
      ConduitGrpcSdk.Logger.error(err as Error);
      return callback(grpcCallbackError(err, errors.SOCKET_PUSH_FAILED));
    }

    //todo definitely missing an error handler here
    //perhaps wrong(?) we send an empty response
    callback(null, {});
  }

  cleanupRoutes() {
    const routes: { action: string; path: string }[] = [];
    Object.keys(this._grpcRoutes).forEach((grpcRoute: string) => {
      const routesArray = this._grpcRoutes[grpcRoute];
      routes.push(
        ...routesArray.map(route => {
          return { action: route.options.action, path: route.options.path };
        }),
      );
    });
    routes.push(...this._sdkRoutes);
    this._internalRouter.cleanupRoutes(routes);
  }

  registerGlobalMiddleware(
    name: string,
    middleware: (req: ConduitRequest, res: Response, next: NextFunction) => void,
    socketMiddleware: boolean = false,
  ) {
    this._globalMiddlewares.push(name);
    if (socketMiddleware) {
      this._socketGlobalMiddlewareHandlers.push(middleware);
    }
    this._internalRouter.registerMiddleware(middleware, socketMiddleware);
  }

  private rebindSocketGlobalMiddlewares() {
    for (const middleware of this._socketGlobalMiddlewareHandlers) {
      this._internalRouter.registerSocketGlobalMiddleware(middleware);
    }
  }

  /**
   * Runs after module-tools stopped the gRPC server. Stops accepting HTTP and socket
   * connections first, lets in-flight HTTP requests finish (bounded), then tears down
   * what they may still use: the event relays and the bus.
   */
  async shutdown(): Promise<void> {
    // Socket.IO disconnects its clients and closes its own listener.
    this.stopStateSync();
    this._internalRouter.stopSockets();
    await this.closeHttpServer();
    if (this.eventRelayManager) {
      await this.eventRelayManager.stop();
    }
    this.grpcSdk.bus?.quit();
  }

  private closeHttpServer(): Promise<void> {
    const server = this._internalRouter.server;
    return new Promise<void>(resolve => {
      // never leave the rest of the shutdown waiting for a stuck connection
      const timer = setTimeout(() => {
        server.closeAllConnections();
        resolve();
      }, HTTP_CLOSE_TIMEOUT_MS);
      timer.unref();
      // also calls back (with ERR_SERVER_NOT_RUNNING) when it never listened
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
      // keep-alive connections without a request would hold close() until they time out
      server.closeIdleConnections();
    });
  }

  getRegisteredRoutes() {
    return this._routes;
  }

  getGrpcRoutes() {
    return this._grpcRoutes;
  }

  registerRoute(route: ConduitRoute): void {
    this._sdkRoutes.push({ action: route.input.action, path: route.input.path });
    this._internalRouter.registerConduitRoute(route);
  }

  private registerEventsNamespace() {
    if (!this.eventsSocket) {
      this.eventsSocket = createEventsSocket(this.grpcSdk, this.eventRelayManager);
    }
    this._internalRouter.registerConduitSocket(this.eventsSocket);
  }

  protected registerSchemas(): Promise<unknown> {
    const promises = Object.values(models).map(model => {
      const modelInstance = model.getInstance(this.grpcSdk.database!);
      return this.grpcSdk
        .database!.createSchemaFromAdapter(modelInstance)
        .then(() => this.database.migrate(modelInstance.name));
    });
    return Promise.all(promises);
  }

  private getHttpPort() {
    const value = process.env['CLIENT_HTTP_PORT'] ?? '3000';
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
    const value = process.env['CLIENT_SOCKET_PORT'] ?? '3001';
    const port = parseInt(value, 10);
    if (isNaN(port)) {
      ConduitGrpcSdk.Logger.error(`Invalid Socket port value: ${port}`);
      process.exit(-1);
    }
    if (port >= 0) {
      return port;
    }
  }

  private async recoverFromState() {
    const r = await this.grpcSdk.state!.getState();
    if (!r || r.length === 0) return;
    const state = parseRouterState(r);
    const entries = Array.isArray(state?.routes) ? state!.routes! : [];
    entries.forEach(entry => {
      try {
        this.internalRegisterRoute(
          entry.routes as RouteT[],
          entry.url,
          undefined,
          true,
          normalizeDeclared(entry.declared),
          entryToken(entry),
        );
      } catch (err) {
        ConduitGrpcSdk.Logger.error(err as Error);
      }
    });
    ConduitGrpcSdk.Logger.log('Recovered routes');
  }

  async patchRouteMiddlewares(
    call: GrpcRequest<PatchAppRouteMiddlewaresRequest>,
    callback: GrpcCallback<Record<string, never>>,
  ) {
    const { path, action, middlewares } = call.request;
    try {
      const moduleUrl = await this.grpcSdk.config.getModuleUrlByName(
        call.metadata!.get('module-name')![0] as string,
      );
      if (!moduleUrl) {
        return callback(grpcCallbackError(errors.MIDDLEWARE_PATCH_FAILED));
      }
      await this._patchRouteMiddlewares(path, action, middlewares, moduleUrl.url);
    } catch (e) {
      return callback(grpcCallbackError(e, errors.MIDDLEWARE_PATCH_FAILED));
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
    /* When moduleUrl is missing, the function is triggered by the router's patchRouteMiddlewares endpoint handler
     moduleUrl is used for permission checks when removing a middleware that belongs to another module from a route */
    if (!moduleUrl) {
      moduleUrl = await this.grpcSdk.config.getModuleUrlByName('router').then(r => r.url);
    }
    // the removals and orders of earlier patches are part of what this patch builds on
    if (persist && (!this._storedMiddleware || !this._storedChains)) {
      await this.refreshStoredMiddleware();
    }
    const { url, routeIndex } = this.findGrpcRoute(path, action);
    if (persist) {
      return this.storeAndApplyPatch(path, action, middlewares, moduleUrl!);
    }
    const route = this.getGrpcRoute(url, routeIndex);
    // Re-applying what is stored: removals of the stored record are not a caller's
    // request, only what is injected has to be registered.
    this.assertRegistered(
      middlewares.filter(m => !(route.options!.middlewares ?? []).includes(m)),
    );
    // State first: when it fails nothing was patched in memory, so this replica never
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
    this._internalRouter.patchRouteMiddlewares({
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
        this._internalRouter.patchRouteMiddlewares({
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

  /** The declared chains of the routes held for a url, as this replica knows them. */
  private declaredOfUrl(url: string): DeclaredChains | undefined {
    const declared: DeclaredChains = {};
    for (const route of this._grpcRoutes[url] ?? []) {
      const options = route.options;
      if (!options?.path || !options.action) continue;
      const key = routeKey(options.action, options.path);
      const chain = this._registeredBase.get(key);
      if (chain) declared[key] = [...chain];
    }
    return Object.keys(declared).length > 0 ? declared : undefined;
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
          this.getGrpcRoute(found.url, found.routeIndex).options!.middlewares ?? [],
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
      const held = this.getGrpcRoute(url, routeIndex).options!.middlewares ?? [];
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
    // the rows kept changing under the state writes: the retry of the run settles it
    await this.updateStateForMiddlewarePatch(
      this.getGrpcRoute(url, routeIndex).options!.middlewares ?? [],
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
      ...(this.getGrpcRoute(found.url, found.routeIndex).options!.middlewares ?? []),
    ];
    const held = {
      rows: this._storedMiddleware?.get(key),
      record: this._storedChains?.get(key),
    };
    const declared = this._registeredBase.get(key);
    return this.grpcSdk.database!.withOptionalTransaction(async db => {
      const rowDocs = await AppMiddleware.getInstance().findMany(
        { path, action },
        { transaction: db },
      );
      const recordDocs = await AppMiddlewareChain.getInstance().findMany(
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
        isRegistered: name => this._internalRouter.hasMiddleware(name),
        check: (route, patch, caller) =>
          this._internalRouter.filterMiddlewaresPatch(route, patch, caller) as [
            string[],
            string[],
          ],
      });
      this.assertRegistered(plan.injected);
      const rows = AppMiddleware.getInstance();
      const records = AppMiddlewareChain.getInstance();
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
      // judged on everything stored, not on what this replica serves: a row of a module
      // that is not registered here is no race
      const written = effectiveChain(plan.base, plan.rows, plan.chain ?? undefined);
      if (isDeepStrictEqual(effectiveChain(plan.base, rowsAfter, recordAfter), written)) {
        return plan;
      }
      const settled = effectiveChain(
        plan.base,
        rowsAfter.filter(row => this._internalRouter.hasMiddleware(row.middleware)),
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
      if (!this._internalRouter.hasMiddleware(name)) {
        throw new GrpcError(status.NOT_FOUND, 'Middleware not registered');
      }
    }
  }

  scheduleMiddlewareApply(retry = false, delayMs?: number) {
    if (this._stateSyncStopped) return;
    if (!retry) this._middlewareRetries = 0;
    if (this._refreshTimeout) {
      clearTimeout(this._refreshTimeout);
      this._refreshTimeout = null;
    }
    this._refreshTimeout = setTimeout(
      () => {
        this._refreshTimeout = null;
        if (this._stateSyncStopped) return;
        // async: a try/catch around the call would not see its rejection (database or
        // core unreachable), and an unhandled one ends the process
        this.applyStoredMiddleware().catch(err =>
          ConduitGrpcSdk.Logger.error(err as Error),
        );
      },
      delayMs ?? (retry ? MIDDLEWARE_APPLY_RETRY_MS : 3000),
    );
    this._refreshTimeout.unref();
  }

  private readonly _skippedMiddlewareWarned = new Set<string>();

  private warnSkippedMiddleware(name: string) {
    if (this._skippedMiddlewareWarned.has(name)) return;
    this._skippedMiddlewareWarned.add(name);
    ConduitGrpcSdk.Logger.warn(
      `Stored middleware "${name}" is not registered: left out of re-registered routes until it is`,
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
    const rows = await AppMiddleware.getInstance().findMany({});
    const chainRecords = await AppMiddlewareChain.getInstance().findMany({});
    // a patch of this replica was written meanwhile: these rows may predate it
    if (
      this._storedMiddleware &&
      (this._patchesInFlight > 0 || epoch !== this._patchEpoch)
    ) {
      // not a refresh: the copy stays as it was
      this._refreshApplied = false;
      return;
    }
    this._refreshApplied = true;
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
      const isRegistered = (name: string) => this._internalRouter.hasMiddleware(name);
      const chain = reappliedChain(
        this.getGrpcRoute(url, routeIndex).options!.middlewares,
        previous,
        next,
        isRegistered,
        { previous: previousChain, next: nextChain },
        this._registeredBase.get(key),
      );
      // Rows left out for a middleware that is not registered yet are for the apply run,
      // which retries until it is.
      if (unregisteredStored(next, isRegistered).length > 0) {
        this.hasAppliedMiddleware = this.hasAppliedMiddleware.filter(k => k !== url);
        this.scheduleMiddlewareApply();
      }
      if (!chain) return;
      // memory only: the sender wrote the shared state, and the database rows are the truth
      this.setGrpcRouteMiddleware(url, routeIndex, chain);
      this._internalRouter.patchRouteMiddlewares({
        path,
        action: action as ConduitRouteActions,
        middlewares: chain,
      });
      ConduitGrpcSdk.Logger.log(`Stored middleware of ${action} ${path} re-applied`);
    } catch (err) {
      // not registered here (yet): its registration reads the copy
      if ((err as ModuleError)?.conduitCode === errors.GRPC_ROUTE_NOT_FOUND.conduitCode)
        return;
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
      this.retryMiddlewareApply();
      return;
    }
    try {
      await this.refreshStoredMiddleware();
    } catch (err) {
      ConduitGrpcSdk.Logger.warn(
        `Reading stored middleware failed: ${(err as Error)?.message}`,
      );
      this.retryMiddlewareApply();
      return;
    }
    let failed = false;
    for (const key of Object.keys(this._grpcRoutes)) {
      if (this._stateSyncStopped) return;
      if (this.hasAppliedMiddleware.includes(key)) {
        continue;
      }
      let keyApplied = true;
      for (const r of this._grpcRoutes[key] ?? []) {
        const { path, action, middlewares } = r.options!;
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
          // the retries repeat the same failure (a middleware that never registers):
          // said on the first attempt of a run and when it gives up
          if (this._middlewareRetries === 0) {
            ConduitGrpcSdk.Logger.warn(
              `Applying stored middleware to ${action} ${path} failed: ${(err as Error)?.message}`,
            );
          }
        }
      }
      // a failed patch leaves the url unmarked so that the next run retries it
      if (keyApplied) {
        this.hasAppliedMiddleware.push(key);
      } else {
        failed = true;
      }
    }
    if (failed) this.retryMiddlewareApply();
  }

  private retryMiddlewareApply() {
    if (this._middlewareRetries >= MIDDLEWARE_APPLY_MAX_RETRIES) {
      ConduitGrpcSdk.Logger.warn(
        'Stored middleware could not be applied to every route, giving up until the next registration',
      );
      return;
    }
    this._middlewareRetries++;
    this.scheduleMiddlewareApply(true);
  }

  private async updateStateForMiddlewarePatch(
    middleware: string[],
    path: string,
    action: string,
    live: () => boolean = () => true,
  ) {
    // returned, so that the ModuleError below reaches the caller instead of being an
    // unhandled rejection of a detached chain
    return this.grpcSdk
      .state!.modifyState(
        unlessExpired(live, async (existingState: Indexable) => {
          const state = existingState ?? {};
          // only into the entry of the registration this replica holds for the route
          const found = this.tryFindGrpcRoute(path, action);
          if (!found) return state;
          return chainIntoEntry(
            state,
            found.url,
            this._grpcRoutes[found.url],
            path,
            action,
            middleware,
            sameRoutes,
          ).state;
        }),
      )
      .then(() => {
        ConduitGrpcSdk.Logger.log('Updated state for patched middleware');
      })
      .catch(e => {
        console.error(e);
        throw new ModuleError(errors.MIDDLEWARE_PATCH_FAILED, (e as Error)?.message);
      });
  }

  findGrpcRoute(path: string, action: string) {
    for (const key of Object.keys(this._grpcRoutes)) {
      const routeArray = this._grpcRoutes[key];
      for (const r of routeArray) {
        if (r.options.path === path && r.options.action === action) {
          return { url: key, routeIndex: routeArray.indexOf(r as RouteT) };
        }
      }
    }
    throw new ModuleError(
      errors.GRPC_ROUTE_NOT_FOUND,
      `Grpc route ${action} ${path} not found`,
    );
  }

  getGrpcRoute(url: string, routeIndex: number) {
    return this._grpcRoutes[url][routeIndex];
  }

  setGrpcRouteMiddleware(url: string, routeIndex: number, middleware: string[]) {
    this._grpcRoutes[url][routeIndex].options!.middlewares = middleware;
  }
}

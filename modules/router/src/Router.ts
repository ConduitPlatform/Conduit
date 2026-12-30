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
  ConduitRequest,
  ConduitRoute,
  ConduitRoutingController,
  ConduitSocket,
  grpcToConduitRoute,
  RouteT,
  setServedPaths,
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
// Lets the sending replica's database write land before stored middleware is applied.
const BUS_APPLY_DELAY_MS = 3000;
const STATE_WRITE_BOUND_MS = 5000;
export const MIDDLEWARE_PATCHED_EVENT = 'router:middleware-patched';

/** Middlewares have no action, so their function names them. */
const servingKey = (route: RouteT) =>
  [route.options?.action, route.options?.path, route.grpcFunction].join(' ');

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
  private _grpcRoutes: {
    [field: string]: RouteT[];
  } = {};
  // Which url answers each route, as instances of a module register the same routes.
  private readonly _servingUrls = new Map<string, string>();
  private readonly _urlModules = new Map<string, string>();
  private _sdkRoutes: { path: string; action: string }[] = [];
  private database: DatabaseProvider;
  private hasAppliedMiddleware: string[] = [];
  // Copy of the AppMiddleware rows; null until the first successful read.
  private _storedMiddleware: StoredPatchIndex | null = null;
  // The same for AppMiddlewareChain records.
  private _storedChains: StoredChainIndex | null = null;
  // Declared chains, state generations and pending state writes per url.
  private _registry = new RouteRegistry();
  private _announce = new AnnounceLimiter(this.stateSyncIntervalMs());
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

  constructor(peerManifestRoot?: string) {
    super('router', peerManifestRoot);
    this.updateHealth(HealthCheckStatus.UNKNOWN, true);
    this._routes = [];
    this._globalMiddlewares = [];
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
    // Before any transport starts: sockets accept connections right away. Sockets that are
    // enabled later get the same middlewares, once, from the routing controller.
    this._security.setupMiddlewares();
    if (config.transports.graphql) {
      this._internalRouter.initGraphQL();
    } else {
      this._internalRouter.stopGraphQL();
    }
    if (config.transports.rest) {
      this._internalRouter.initRest();
    } else {
      this._internalRouter.stopRest();
    }
    if (config.transports.sockets) {
      this._internalRouter.setSocketSettings(socketSettingsFromConfig(config));
      this._internalRouter.initSockets();
      await this.eventRelayManager.start();
    } else {
      await this.eventRelayManager?.stop();
      this._internalRouter.stopSockets();
    }

    if (config.transports.sockets) {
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

  // The fresh id lets modules tell announcements apart, as they cannot see a restart
  // when the new replica is ready before the old one stops.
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

  // Asks modules to register again, since only they know their newest registration. At
  // most once per state sync interval.
  private requestAnnounce() {
    if (this._announce.request(Date.now())) this.announceStarted();
  }

  private markUnapplied(url: string) {
    this.hasAppliedMiddleware = this.hasAppliedMiddleware.filter(key => key !== url);
  }

  private stateSyncIntervalMs() {
    const value = parseInt(process.env.ROUTER_STATE_SYNC_INTERVAL_MS ?? '', 10);
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_STATE_SYNC_INTERVAL_MS;
  }

  private scheduleStateSync() {
    if (this._stateSyncStopped) return;
    // Re-armed after each run so that runs do not overlap.
    this._stateSyncTimer = setTimeout(() => {
      // Another replica may have patched routes meanwhile.
      this.refreshStoredMiddleware()
        .then(
          applied => applied,
          err => {
            ConduitGrpcSdk.Logger.warn(
              `Refreshing stored middleware failed: ${(err as Error)?.message}`,
            );
            return false;
          },
        )
        // Chains in the state are only reconciled from a copy that was just read.
        .then(refreshed => this.syncRoutesToState(refreshed))
        .catch(err => ConduitGrpcSdk.Logger.warn(`Routes state sync failed: ${err}`))
        .finally(() => {
          // Make an announcement requested within the interval of the last one.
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
    // Core registers routes here but is not in the module list.
    try {
      const core = await this.grpcSdk.config.getModuleUrlByName('core');
      if (core?.url) urls.add(core.url);
    } catch {
      // Core's routes are skipped for this run.
    }
    return urls;
  }

  // Route state sync
  //
  // The routes of each module url exist in memory (`_grpcRoutes`), in one entry of the
  // shared Redis state (`state.routes`) and in the `router` bus message that announces a
  // registration to the other replicas. Bus messages can be lost or reordered, so the
  // state entry wins: on every state sync a replica takes an entry that differs from what
  // it holds, writes back an entry that Redis lost, and retries a registration whose state
  // write failed. Each entry has a generation number that grows with every write. A retry
  // only succeeds if the entry still has the generation the module registered on, so it
  // cannot overwrite a later registration. If Redis went back to a lower generation
  // (failover, restore), the replica writes its own copy back and asks modules to
  // register again. Middleware patches are stored in the database; a copy is kept in
  // memory and applied on top of each route's declared chain.
  /**
   * Runs the state sync: takes routes missing from memory, reconciles the held ones and
   * writes back entries Redis lost. Recovery on start only reads the state, so without
   * this a router starting later would lack the routes Redis lost.
   */
  private async syncRoutesToState(refreshed = true) {
    // Registrations made while this run awaits make what was read stale for their url.
    const mark = this._registry.mark();
    const raw = await this.grpcSdk.state!.getState();
    const stateRaw = parseRouterState(raw);
    const registered = await this.registeredModuleUrls();
    this.dropRoutesOfLeftUrls(registered);
    // Take routes whose bus message was lost.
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
        this.markUnapplied(entry.url);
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
          // Checked again under the lock; an entry written meanwhile is kept.
          const result = addMissingRoutes(
            existing ?? {},
            this._grpcRoutes,
            registered,
            url => this.declaredOfUrl(url),
            url => this._registry.highestSeen(url),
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
    this.requestAnnounce();
  }

  /**
   * Compares the routes this replica holds with the shared state and settles each url
   * (see reconcileAction): takes a differing entry, retries a pending write, or restores
   * an entry that went back to an older generation.
   */
  private async reconcileHeldRoutes(
    stateRaw: RouterState | null,
    refreshed = true,
    mark: ReadonlyMap<string, number> = this._registry.mark(),
    registered?: ReadonlySet<string>,
  ) {
    // Urls whose seen generation must not be recorded from this read.
    const unsettled = new Set<string>();
    const entries = Array.isArray(stateRaw?.routes) ? stateRaw!.routes! : [];
    for (const entry of entries) {
      if (!entry || typeof entry.url !== 'string' || !this._grpcRoutes[entry.url])
        continue;
      const url = entry.url;
      // Registered after the state was read, or its module left this url.
      if (this._registry.moved(mark, url) || (registered && !registered.has(url))) {
        unsettled.add(url);
        continue;
      }
      try {
        const shared = normalizeDeclared(entry.declared);
        const held = this._grpcRoutes[url];
        const differs = this._registry.entryDiffers(
          url,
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
          this.markUnapplied(url);
          this.scheduleMiddlewareApply(false, BUS_APPLY_DELAY_MS);
          ConduitGrpcSdk.Logger.warn(
            `Took the registration of ${url} from the shared state`,
          );
        } else if (action === 'restore') {
          // The state went back to an older entry (Redis lost its last write in a failover,
          // or a backup was restored). Write our newer copy back, provided the entry is
          // still the one we read, and ask modules to register again.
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
          this._registry.written(url, entryToken(entry));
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
    // A later read with a lower generation than recorded here means the state went back.
    this._registry.sawState(entries, Object.keys(this._grpcRoutes), unsettled);
    await this.reconcileChains(stateRaw, refreshed);
  }

  /**
   * The chain each held route should have, the same on every replica: its declared chain
   * plus the stored patches.
   */
  private expectedChains() {
    // Keyed by url: two modules may register the same action and path.
    const expected = new Map<string, Map<string, string[]>>();
    if (!this._storedMiddleware || !this._storedChains) return expected;
    for (const [url, routes] of Object.entries(this._grpcRoutes)) {
      for (const route of routes) {
        const options = route.options;
        if (!options?.path || !options.action) continue;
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
        if (!options?.path || !options.action) continue;
        const key = routeKey(options.action, options.path);
        const chain = expected.get(url)?.get(key);
        if (!chain || isDeepStrictEqual(options.middlewares ?? [], chain)) continue;
        try {
          this.setGrpcRouteMiddleware(url, routes.indexOf(route), chain);
          corrected.push(key);
          // Another instance answers it, with its own chain.
          if (this.findGrpcRoute(options.path, options.action).url !== url) continue;
          this._internalRouter.patchRouteMiddlewares({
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

  private async reconcileChains(stateRaw: RouterState | null, refreshed: boolean) {
    // A stale copy may predate another replica's patch, so only a fresh one is used.
    if (this._patchesInFlight > 0 || !refreshed) return;
    for (const key of this.correctChains()) {
      ConduitGrpcSdk.Logger.warn(
        `Chain of ${key} corrected to what its module declared and the stored patches give`,
      );
    }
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

  /** The state chains that differ from the expected ones, for this replica's own entries. */
  private staleStateByUrl(state: RouterState | null) {
    const byUrl = new Map<string, StateChain[]>();
    const expected = this.expectedChains();
    if (expected.size === 0) return byUrl;
    for (const entry of state?.routes ?? []) {
      const url = entry?.url;
      if (typeof url !== 'string' || !this._grpcRoutes[url]) continue;
      const differs = this._registry.entryDiffers(
        url,
        this._grpcRoutes[url],
        { routes: entry.routes, declared: normalizeDeclared(entry.declared) },
        sameRoutes,
      );
      const ours = !!normalizeDeclared(entry.declared) && !differs;
      const stale = staleStateChains([entry], () =>
        ours ? key => expected.get(url)?.get(key) : undefined,
      );
      if (stale.length > 0) byUrl.set(url, stale);
    }
    return byUrl;
  }

  async highAvailability() {
    if (this._haInitialized) return;
    this._haInitialized = true;
    // Loaded first so that registering modules are patched before being served.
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
        // Taken as sent; the next state sync corrects an out-of-order message.
        try {
          this.internalRegisterRoute(
            messageParsed.routes,
            messageParsed.url,
            undefined,
            true,
            normalizeDeclared(messageParsed.declared),
            readGeneration(messageParsed.generation) ?? 'unnumbered',
          );
          this.markUnapplied(messageParsed.url);
          this.scheduleMiddlewareApply(false, BUS_APPLY_DELAY_MS);
        } catch (err) {
          ConduitGrpcSdk.Logger.error(err as Error);
        }
      },
      'router-ha',
    );
    // The message only names the route; each replica reads the rows from the database.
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
   * Writes a registration to the shared state and publishes it to the other replicas. A
   * failed write leaves it pending; the state sync retries with `expect`.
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
          if (
            origin.token !== undefined &&
            this._registry.superseded(url, origin.token)
          ) {
            return existingState;
          }
          const stored = (
            existingState?.routes as { url?: string; generation?: number }[] | undefined
          )?.find(e => e?.url === url);
          // Only the first write records the generation the registration was made on.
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
            this._registry.highestSeen(url),
          );
          // Abandoned under the lock: a refused write past its bound never reports back.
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
          // A later registration exists; the next state sync takes the state.
          if (origin.token !== undefined) this._registry.abandon(url, origin.token);
          return;
        }
        const token = result.generation ?? 'unnumbered';
        if (origin.token !== undefined) this._registry.settled(url, origin.token, token);
        else if (origin.restore) this._registry.written(url, token);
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
      // A replay does not rebuild the routes, but the state is still compared and written
      // when it differs, which repairs a replica that missed the announcement or a lost entry.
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
    // Routes from the bus or the shared state are taken as sent (planTrustedRegistration).
    trusted = false,
    // Chains the sender says the module declared; absent in entries from older replicas.
    declared?: DeclaredChains,
    // Generation of the state entry or bus message the routes came with.
    token?: EntryToken,
  ): RegistrationPlan<RouteT> {
    if (!trusted) {
      // Patches are stored for the paths served, but modules send paths without their name.
      setServedPaths(incoming, moduleName === 'core' ? undefined : moduleName);
    }
    const plan = trusted
      ? planTrustedRegistration(this._grpcRoutes[url], incoming)
      : planRegistration(this._grpcRoutes[url], incoming, this._storedMiddleware, {
          isRegistered: name => this._internalRouter.hasMiddleware(name),
          onUnregistered: (name, route) => this.warnUnregisteredMiddleware(name, route),
          chains: this._storedChains,
        });
    // Keeps the unpatched routes to tell declared middlewares from injected ones.
    this._registry.register({
      url,
      routes: incoming,
      trusted,
      declared,
      token,
    });
    if (moduleName) this._urlModules.set(url, moduleName);
    if (!plan.changed) {
      // The module is back at an address it had: another one answers its routes since.
      if (moduleName && this.servedByOtherInstance(url, moduleName)) {
        this.serveRoutes(url);
      }
      return plan;
    }
    const routes = plan.routes;
    // Stored patches could not be applied to these routes; the next apply retries the url.
    if (plan.needsApply) {
      this.markUnapplied(url);
    }
    if (routes.length > 0) {
      this._grpcRoutes[url] = routes;
      this.serveRoutes(url);
    }
    this.cleanupRoutes();
    return plan;
  }

  /** Sends the requests of the routes held for a url to that url. */
  private serveRoutes(url: string) {
    const routes = this._grpcRoutes[url];
    const processedRoutes = grpcToConduitRoute(
      'Router',
      { routes: [...routes], routerUrl: url },
      undefined,
      this.grpcSdk.grpcToken,
    );
    this._internalRouter.registerRoutes(processedRoutes, url);
    for (const route of routes) this._servingUrls.set(servingKey(route), url);
  }

  private servedByOtherInstance(url: string, moduleName: string) {
    return this._grpcRoutes[url].some(route => {
      const serving = this._servingUrls.get(servingKey(route));
      return (
        serving !== undefined &&
        serving !== url &&
        (this._urlModules.get(serving) ?? moduleName) === moduleName
      );
    });
  }

  /**
   * Drops routes held for a url that no module is registered at when another url holds
   * the same routes, as happens after a module moves. Registered urls keep what they share.
   */
  private dropRoutesOfLeftUrls(registered: ReadonlySet<string>) {
    const lost = this._registry.pruneStale(url => registered.has(url), this._grpcRoutes);
    if (lost.length === 0) return;
    for (const { url, keys } of lost) {
      const gone = new Set(keys);
      const kept = this._grpcRoutes[url].filter(
        route =>
          !route.options?.path ||
          !route.options.action ||
          !gone.has(routeKey(route.options.action, route.options.path)),
      );
      if (kept.length === 0) {
        delete this._grpcRoutes[url];
        this._registry.forget(url);
      } else this._grpcRoutes[url] = kept;
      this.markUnapplied(url);
    }
    // The left url may still answer routes that a registered url holds, too.
    const left = new Set(lost.map(entry => entry.url));
    for (const [url, routes] of Object.entries(this._grpcRoutes)) {
      if (!registered.has(url)) continue;
      if (
        routes.some(route => left.has(this._servingUrls.get(servingKey(route)) ?? ''))
      ) {
        this.serveRoutes(url);
      }
    }
    this.cleanupRoutes();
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
    this._internalRouter.registerMiddleware(middleware, socketMiddleware);
  }

  // Runs after module-tools stopped the gRPC server: stop accepting connections, let
  // in-flight HTTP requests finish (bounded), then tear down the event relays and bus.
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
      // Registered here before this ran: the state sync settles it.
      if (this._registry.isPending(entry.url)) return;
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
    // The state may have missed a patch, or be a restored backup: the rows win over it.
    // Read after it, so that they are not older than what it holds.
    await this.refreshStoredMiddleware().catch(err =>
      ConduitGrpcSdk.Logger.warn(
        `Refreshing stored middleware failed: ${(err as Error)?.message}`,
      ),
    );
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
    // False when re-applying patches that are already stored.
    persist = true,
  ) {
    /* When moduleUrl is missing, the function is triggered by the router's patchRouteMiddlewares endpoint handler
     moduleUrl is used for permission checks when removing a middleware that belongs to another module from a route */
    const byAdmin = !moduleUrl;
    if (!moduleUrl) {
      moduleUrl = await this.grpcSdk.config.getModuleUrlByName('router').then(r => r.url);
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
    this._internalRouter.patchRouteMiddlewares({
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
        this._internalRouter.patchRouteMiddlewares({
          path,
          action: action as ConduitRouteActions,
          middlewares: plan.patched,
        });
      }
      // The other instances of the module hold the route, too.
      this.correctChains();
    } catch (e) {
      failure = e;
    } finally {
      this._patchesInFlight--;
      this._patchEpoch++;
    }
    if (!failure) {
      // On failure the patch stays stored; other replicas read it from the database.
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
          this.getGrpcRoute(found.url, found.routeIndex).options!.middlewares ?? [],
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
      const held = this.getGrpcRoute(url, routeIndex).options!.middlewares ?? [];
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
      this.getGrpcRoute(url, routeIndex).options!.middlewares ?? [],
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
        // Its module may be gone for good, with a route that answers 500 until then.
        mayDeleteRow: row =>
          byAdmin && !this._internalRouter.hasMiddleware(row.middleware),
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
        // Async: the rejection must be caught here, an unhandled one ends the process.
        this.applyStoredMiddleware().catch(err =>
          ConduitGrpcSdk.Logger.error(err as Error),
        );
      },
      delayMs ?? (retry ? MIDDLEWARE_APPLY_RETRY_MS : 3000),
    );
    this._refreshTimeout.unref();
  }

  private readonly _unregisteredWarned = new Set<string>();

  private warnUnregisteredMiddleware(name: string, route: string) {
    const warning = `${name} ${route}`;
    if (this._unregisteredWarned.has(warning)) return;
    this._unregisteredWarned.add(warning);
    ConduitGrpcSdk.Logger.warn(
      `Stored middleware "${name}" is not registered: route ${route} answers 500 until it is, or until an admin removes it from the route`,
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
    const rows = await AppMiddleware.getInstance().findMany({});
    const chainRecords = await AppMiddlewareChain.getInstance().findMany({});
    // A patch of this replica was written meanwhile, so these rows may predate it.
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
    // Also what registered before the first load, was recovered from the state or is
    // held for another instance of its module.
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
      this._internalRouter.patchRouteMiddlewares({
        path,
        action: action as ConduitRouteActions,
        middlewares: chain,
      });
      ConduitGrpcSdk.Logger.log(`Stored middleware of ${action} ${path} re-applied`);
    } catch (err) {
      // Not registered here yet; its registration reads the copy.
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
      // A failed patch leaves the url unmarked, so the next run retries it.
      if (await this.applyStoredMiddlewareTo(key)) {
        this.hasAppliedMiddleware.push(key);
      } else {
        failed = true;
      }
    }
    if (failed) this.retryMiddlewareApply();
  }

  /** Applies the stored middleware to the routes of one url; false when a patch failed. */
  private async applyStoredMiddlewareTo(key: string): Promise<boolean> {
    let applied = true;
    for (const r of this._grpcRoutes[key] ?? []) {
      const { path, action, middlewares } = r.options!;
      const chain = this.storedChainFor(action, path, middlewares);
      if (!chain || isDeepStrictEqual(chain, middlewares ?? [])) {
        continue;
      }
      try {
        await this._patchRouteMiddlewares(path, action, chain, undefined, false);
      } catch (err) {
        applied = false;
        // Retries repeat the same failure, so only the first attempt of a run is logged.
        if (this._middlewareRetries === 0) {
          ConduitGrpcSdk.Logger.warn(
            `Applying stored middleware to ${action} ${path} failed: ${(err as Error)?.message}`,
          );
        }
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
    // Returned so that the ModuleError below reaches the caller.
    return this.grpcSdk
      .state!.modifyState(
        unlessExpired(live, async (existingState: Indexable) => {
          const state = existingState ?? {};
          // Only update the entry of the registration this replica holds.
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

  /** The route as held for the instance that answers it, else for the first that has it. */
  findGrpcRoute(path: string, action: string) {
    let found: { url: string; routeIndex: number } | undefined;
    for (const [url, routes] of Object.entries(this._grpcRoutes)) {
      const routeIndex = routes.findIndex(
        r => r.options.path === path && r.options.action === action,
      );
      if (routeIndex === -1) continue;
      if (this._servingUrls.get(servingKey(routes[routeIndex])) === url) {
        return { url, routeIndex };
      }
      found ??= { url, routeIndex };
    }
    if (found) return found;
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

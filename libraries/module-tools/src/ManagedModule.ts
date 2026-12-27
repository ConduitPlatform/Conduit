import { ConduitServiceModule, ConfigController, GrpcServer } from './classes/index.js';
import { kebabCase } from 'lodash-es';
import { status } from '@grpc/grpc-js';
import convict from 'convict';
import { ConduitService, ModuleLifecycleStage } from './interfaces/index.js';
import {
  ConduitGrpcSdk,
  GrpcRequest,
  GrpcResponse,
  SetConfigRequest,
  SetConfigResponse,
} from '@conduitplatform/grpc-sdk';
import {
  assertGrpcKeyConfigured,
  initializeSdk,
  merge,
  parseBusJson,
  readConduitPeersManifest,
} from './utilities/index.js';
import type { ConduitPeersManifest } from './utilities/conduitPeers.js';
import { convictConfigParser } from './utilities/convictConfigParser.js';
import {
  registerWithRetry,
  registrationRetryDelayMs,
} from './utilities/registrationRetry.js';
import { sleepUnref } from './utilities/sleepUnref.js';
import { createReplayScheduler } from './utilities/replayScheduler.js';
import {
  CORE_REPLAY_REQUESTED_CHANNEL,
  createCoreReplayRequestedHandler,
} from './utilities/coreReplayRequested.js';
import {
  createRouterStartedHandler,
  ROUTER_STARTED_CHANNEL,
} from './utilities/routerStarted.js';
import { waitWithPeriodicWarning } from './utilities/periodicWarning.js';
import { createShutdownController } from './utilities/shutdownSequence.js';
import { parseNonNegativeIntEnv } from './utilities/envNumbers.js';
import { reconcileStoredModuleConfig } from './utilities/reconcileModuleConfig.js';
import { restoreRedactedSecrets } from './utilities/redactSensitiveConfig.js';
import { mergePeerEdges, replayPeerEvents } from './utilities/peerTransitions.js';
import { RoutingManager } from './routing/index.js';
import { RoutingController } from './routing/RoutingController.js';

const PEER_WAIT_WARN_INTERVAL_MS = 30_000;
// Replays after a re-registration: collapse bursts, and never closer than this together
// (the SDK also re-registers after every harmless stream recycle, about every 5 minutes).
const REPLAY_QUIET_MS = 2_000;
const REPLAY_MIN_INTERVAL_MS = 15_000;
// the replicas of a module all notice the same core rollout: spread their announcements
const REPLAY_JITTER_MS = 2_000;
const ROUTER_STARTED_SUBSCRIBER = 'module-tools:router-started-replay';
const CORE_REPLAY_SUBSCRIBER = 'module-tools:core-replay-requested';

export abstract class ManagedModule<T> extends ConduitServiceModule {
  readonly config?: convict.Config<T>;
  configOverride: boolean = false;
  service?: ConduitService;
  protected abstract readonly configSchema?: object;
  protected abstract readonly metricsSchema?: object;
  private readonly serviceAddress: string;
  private readonly servicePort: string;
  private _moduleState: ModuleLifecycleStage;
  private _declaredPeerWatchDisposers: (() => void)[] = [];
  private _cachedPeersManifest: ConduitPeersManifest | null | undefined;
  private _lastPeerBatchStates: Record<string, boolean> = {};
  private readonly _peerManifestRoot?: string;
  private _configInitialized = false;
  private _pendingConfigUpdates: string[] = [];
  private _processingConfig = false;
  private _configChange: Promise<void> = Promise.resolve();
  private _shutdownHooks: (() => void | Promise<void>)[] = [];
  private _shutdownHandlersInstalled = false;
  private _cancelReplays?: () => void;
  private _disposeReRegistered?: () => void;
  private _coreReplay?: { trigger(): void };
  private _routerReplay?: { trigger(): void };
  private _busListenersInstalled = false;
  private _replayDisposers: (() => void)[] = [];

  protected constructor(moduleName: string, peerManifestRoot?: string) {
    super(moduleName);
    this._peerManifestRoot = peerManifestRoot;
    this._moduleState = ModuleLifecycleStage.CREATE_GRPC;
    if (!process.env.CONDUIT_SERVER) {
      throw new Error('CONDUIT_SERVER is undefined, specify Conduit server URL');
    }
    this.servicePort = process.env.GRPC_PORT ?? '5000';
    this.serviceAddress =
      // @compat (v0.15): SERVICE_IP -> SERVICE_URL
      process.env.SERVICE_URL || process.env.SERVICE_IP || '0.0.0.0:' + this.servicePort;
    try {
      this.grpcSdk = initializeSdk(process.env.CONDUIT_SERVER, this.name, true, () => {
        // The module's own state, never NOT_SERVING because of shutdown: core is not told
        // about it (it notices through its checks) and a stray re-registration must not
        // downgrade the module for the replicas that stay.
        return this.healthState;
      });
    } catch (e) {
      throw new Error('Failed to initialize grpcSdk');
    }
  }

  protected get configInitialized() {
    return this._configInitialized;
  }

  get name() {
    return this._moduleName;
  }

  get address() {
    return this._address;
  }

  async start() {
    assertGrpcKeyConfigured();
    // Before anything that can wait on core, so SIGTERM works at every stage.
    this.installShutdownHandlers();
    await this.grpcSdk.initialize();
    // shutdown began while waiting for core: the shutdown sequence owns the exit
    if (this.shuttingDown) return;
    this.installReRegistrationReplay();
    this.initialize(this.serviceAddress, this.servicePort);
    try {
      await this.preRegisterLifecycle();
    } catch (err) {
      ConduitGrpcSdk.Logger.error('Failed to initialize server');
      ConduitGrpcSdk.Logger.error(err as Error);
      this.exitUnlessShuttingDown();
      return;
    }
    // Core restarting or being unreachable mid-startup is transient: retry with backoff.
    // Only PERMISSION_DENIED, UNAUTHENTICATED and INVALID_ARGUMENT from core are permanent.
    let registered = false;
    try {
      registered = await registerWithRetry({
        register: () =>
          this.grpcSdk.config.registerModule(this.name, this.address, this.healthState),
        sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
        shouldStop: () => this.shuttingDown,
        onRetry: (err, attempt, delayMs) =>
          ConduitGrpcSdk.Logger.warn(
            `Failed to register with core (attempt ${attempt + 1}): ${
              (err as Error)?.message ?? err
            }. Retrying in ${delayMs}ms`,
          ),
      });
    } catch (err) {
      ConduitGrpcSdk.Logger.error('Failed to register with core');
      ConduitGrpcSdk.Logger.error(err as Error);
      this.exitUnlessShuttingDown();
      return;
    }
    if (!registered) return; // shutting down
    // Registration may have completed just as a signal arrived: do not start activating a
    // module that is going away, the shutdown handler owns the exit.
    if (this.shuttingDown) return;
    await this.postRegisterLifecycle().catch((err: Error) => {
      ConduitGrpcSdk.Logger.error('Failed to activate module');
      ConduitGrpcSdk.Logger.error(err);
      this.exitUnlessShuttingDown();
    });
  }

  /** A startup failure must not race the shutdown handler, which owns the exit code. */
  private exitUnlessShuttingDown() {
    if (this.shuttingDown) return;
    process.exit(-1);
  }

  /**
   * Core may lose what the module announced at startup (it restarted and its Redis was
   * empty), and so may the router: whenever the SDK registered the module with core
   * again, announce the config schema and the admin routes again, and whenever the router
   * comes back, the client routes. Everything replayed is idempotent on the receiver.
   */
  private installReRegistrationReplay() {
    if (this._cancelReplays) return;
    const schedulerFor = (what: string, run: () => Promise<void>) =>
      createReplayScheduler({
        run,
        sleep: sleepUnref,
        now: () => Date.now(),
        shouldStop: () => this.shuttingDown,
        quietMs: REPLAY_QUIET_MS,
        jitterMs: () => Math.floor(Math.random() * REPLAY_JITTER_MS),
        minIntervalMs: REPLAY_MIN_INTERVAL_MS,
        retryDelayMs: registrationRetryDelayMs,
        onError: err =>
          ConduitGrpcSdk.Logger.warn(
            `Could not announce ${what} again: ${
              (err as Error)?.message ?? err
            }. Retrying until it succeeds`,
          ),
        onRecovered: () => ConduitGrpcSdk.Logger.info(`Announced ${what} again`),
      });
    const coreReplay = schedulerFor('this module to core', () =>
      this.replayCoreRegistrations(),
    );
    const routerReplay = schedulerFor('the routes to the router', () =>
      this.replayClientRoutes(),
    );
    this._coreReplay = coreReplay;
    this._routerReplay = routerReplay;
    this._cancelReplays = () => {
      coreReplay.cancel();
      routerReplay.cancel();
    };
    // absent on older SDK versions
    const sdk = this.grpcSdk as {
      onReRegistered?: (
        listener: (info: { replayNeeded?: boolean; tookOver?: boolean }) => void,
      ) => () => void;
    };
    const disposers = this._replayDisposers;
    const offReRegistered = sdk.onReRegistered?.(info => {
      // false: the core that answered is one this process already announced itself to.
      // Absent on older SDK versions, which tell nothing: announce.
      if (info.replayNeeded !== false) coreReplay.trigger();
      // the router sends the module's requests to the instance this one replaces
      if (info.tookOver && RoutingManager.hasRegistered('client')) routerReplay.trigger();
    });
    if (offReRegistered) disposers.push(offReRegistered);
    if (this.name !== 'router') {
      // A rise only: the router answering again after a restart, possibly with nothing
      // (Redis lost its routes). Modules that declare a router watch refresh their routes
      // themselves too; registering twice is harmless.
      disposers.push(
        this.grpcSdk.watchPeer(
          'router',
          () => {
            if (RoutingManager.hasRegistered('client')) routerReplay.trigger();
          },
          { edge: 'rising', syncInitialState: false },
        ),
      );
    }
    this._disposeReRegistered = () => {
      for (const d of this._replayDisposers) d();
    };
  }

  /**
   * The bus replay requests. The event bus only exists once `initializeEventBus` ran
   * (during the pre-register lifecycle), later than the rest of the replay wiring, so
   * this is called right after it. Once.
   */
  private installBusReplayListeners() {
    const coreReplay = this._coreReplay;
    const routerReplay = this._routerReplay;
    if (this._busListenersInstalled || this.shuttingDown) return;
    if (!coreReplay || !routerReplay) return;
    const bus = this.grpcSdk.bus;
    if (!bus) return;
    this._busListenersInstalled = true;
    // Core asks when its shared state lost or went back on something it holds (a
    // failover, FLUSHALL), which no module could see: through the same scheduler as a
    // re-registration, so they share its quiet window and minimum interval. Older cores
    // never ask.
    bus.subscribe(
      CORE_REPLAY_REQUESTED_CHANNEL,
      createCoreReplayRequestedHandler({
        isShuttingDown: () => this.shuttingDown,
        isRegistered: () => this.registered,
        trigger: () => coreReplay.trigger(),
      }),
      CORE_REPLAY_SUBSCRIBER,
    );
    this._replayDisposers.push(() =>
      this.grpcSdk.bus?.unsubscribe(CORE_REPLAY_SUBSCRIBER),
    );
    if (this.name === 'router') return;
    // The router also says so itself when it is ready for registrations; the rising edge
    // watched above only sees it when the module's health check observed the router down
    // in between, which a fast restart or a replica takeover does not show.
    bus.subscribe(
      ROUTER_STARTED_CHANNEL,
      createRouterStartedHandler({
        isRouter: false,
        isShuttingDown: () => this.shuttingDown,
        hasClientRoutes: () => RoutingManager.hasRegistered('client'),
        trigger: () => routerReplay.trigger(),
      }),
      ROUTER_STARTED_SUBSCRIBER,
    );
    this._replayDisposers.push(() =>
      this.grpcSdk.bus?.unsubscribe(ROUTER_STARTED_SUBSCRIBER),
    );
  }

  /** One replay pass towards core. Rejects only when core does not answer `configure`. */
  private async replayCoreRegistrations() {
    // before that, the startup sequence itself announces everything
    if (this.shuttingDown || !this.registered) return;
    if (this.config && this._configInitialized) {
      // The live config, not override: when core still has one it wins, and when it
      // lost it, it is restored from what this module runs with instead of defaults.
      // The answer is not applied: it would re-run onConfig on every replay.
      await this.grpcSdk.config.configure(
        this.config.getProperties(),
        convictConfigParser(this.config.getSchema()),
        false,
      );
    }
    await RoutingManager.replayAll('admin');
    ConduitGrpcSdk.Logger.info('Announced config schema and admin routes to core again');
  }

  private async replayClientRoutes() {
    if (this.shuttingDown || !this.registered) return;
    await RoutingManager.replayAll('client');
    ConduitGrpcSdk.Logger.info('Announced routes to the router again');
  }

  /**
   * Registers cleanup that must run on SIGTERM/SIGINT (close realtime resources, quit the bus...).
   * Hooks run once, concurrently, strictly after the gRPC server stopped (in-flight calls
   * finished or were forced) and within what is left of SHUTDOWN_TIMEOUT_MS (at least a
   * third of it). A throwing hook is logged and does not stop the others or the shutdown;
   * one that overruns is abandoned. The shared handler exits the process: hooks must not
   * call process.exit.
   */
  registerShutdownHook(hook: () => void | Promise<void>) {
    this._shutdownHooks.push(hook);
  }

  /**
   * SIGTERM/SIGINT: readiness and `""` go NOT_SERVING (calls are still served), drain,
   * tryShutdown (GOAWAY), then the hooks, exit 0 (130 after SIGINT). A second signal exits
   * at once. Does not deregister or tell core: other replicas of this module may be alive.
   */
  private installShutdownHandlers() {
    if (this._shutdownHandlersInstalled) return;
    this._shutdownHandlersInstalled = true;
    const controller = createShutdownController({
      beginShutdown: () => {
        this.beginShutdown();
        RoutingManager.beginShutdown();
        this._cancelReplays?.();
        this._disposeReRegistered?.();
        // stop re-registering and probing core; absent on older SDK versions
        (this.grpcSdk as { beginShutdown?: () => void }).beginShutdown?.();
      },
      // nothing to drain if core never learned about this replica
      drainMs: () =>
        this.registered ? parseNonNegativeIntEnv(process.env.SHUTDOWN_DRAIN_MS, 5000) : 0,
      isInteractive: () => Boolean(process.stdin.isTTY),
      now: () => Date.now(),
      timeoutMs: parseNonNegativeIntEnv(process.env.SHUTDOWN_TIMEOUT_MS, 15000),
      sleep: sleepUnref,
      hooks: () => this._shutdownHooks.splice(0),
      tryShutdownServer: async () => this.grpcServer?.tryShutdown(),
      forceShutdownServer: () => this.grpcServer?.forceShutdown(),
      exit: code => process.exit(code),
      log: {
        warn: msg => ConduitGrpcSdk.Logger.warn(msg),
        error: msg => ConduitGrpcSdk.Logger.error(msg),
      },
    });
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      process.on(signal, () => {
        ConduitGrpcSdk.Logger.log(`Received ${signal}`);
        void controller.handleSignal(signal);
      });
    }
  }

  /**
   * This is the first function triggered on module spin up.
   * @param address {string} external address:port of service (LoadBalancer)
   * @param port {string} port to bring up gRPC service
   */
  initialize(address: string, port: string) {
    this._address = address;
    this._port = port;
    if (this.configSchema) {
      (this.config as unknown) = convict(this.configSchema);
    }
  }

  /**
   * This is triggered before spinning up the Grpc Server
   * of the module. On this stage, the redis bus and state have
   * not yet been initialized, and only communications with Conduit core
   * have been established.
   */
  async preServerStart() {}

  /**
   * This is triggered right after Grpc Server start.
   * At this stage the core module will communicate with your service
   * for health checks, and the Bus and State management mechanics
   * are online and available.
   */
  async onServerStart() {}

  /**
   * Triggers right before registering the module with Conduit Core.
   */
  async preRegister() {}

  /**
   * Triggers when module has been registered with Conduit Core
   * This is the step where you should initialize your
   * module's general routing (admin or client) and any other operation,
   * that would require other modules being able to reach you
   */
  async onRegister() {}

  /**
   * This is triggered when the module receives new configuration.
   * At this step the configuration has not been checked yet,
   * and has only been parsed.
   * @param config
   */
  async preConfig(config: T) {
    return config;
  }

  /**
   * This is triggered when new configuration has been applied.
   * This happens either when changes are being made on the configuration,
   * or on module start up, where the config is recovered from the database.
   * In either case the configuration is now available through the
   * Config Controller of the sdk.
   */
  async onConfig() {}

  /**
   * Registers common and module-specific metric types.
   */
  async registerMetrics() {
    if (ConduitGrpcSdk.Metrics) {
      ConduitGrpcSdk.Metrics.initializeDefaultMetrics();
      if (this.metricsSchema) {
        Object.values(this.metricsSchema).forEach(metric => {
          ConduitGrpcSdk.Metrics!.registerMetric(metric.type, metric.config);
        });
      }
    }
  }

  /**
   * Initializes metric startup values.
   * Implemented by individual modules.
   */
  async initializeMetrics() {}

  protected getPeerManifestRoot(): string {
    return this._peerManifestRoot ?? process.cwd();
  }

  protected loadConduitPeersManifest(): ConduitPeersManifest | null {
    if (this._cachedPeersManifest === undefined) {
      this._cachedPeersManifest = readConduitPeersManifest(this.getPeerManifestRoot());
    }
    return this._cachedPeersManifest;
  }

  private validateDeclaredPeerNames(names: string[]): void {
    const known = new Set(this.grpcSdk.getKnownModuleNames());
    for (const n of names) {
      if (!known.has(n)) {
        ConduitGrpcSdk.Logger.warn(
          `Declared Conduit peer "${n}" is not a known built-in module (see ConduitGrpcSdk.getKnownModuleNames).`,
        );
      }
    }
  }

  protected async awaitPeersFromManifest(): Promise<void> {
    const manifest = this.loadConduitPeersManifest();
    const peers = manifest?.peers?.await;
    if (!peers?.length) return;
    this.validateDeclaredPeerNames(peers);
    // Keep waiting (the module cannot work without its peers), but say what for.
    await Promise.all(
      peers.map(m =>
        waitWithPeriodicWarning(
          () => this.grpcSdk.awaitPeer(m),
          PEER_WAIT_WARN_INTERVAL_MS,
          elapsedMs =>
            ConduitGrpcSdk.Logger.warn(
              `Still waiting for required peer module "${m}" (${Math.round(
                elapsedMs / 1000,
              )}s)`,
            ),
        ),
      ),
    );
  }

  protected registerDeclaredPeerWatches(): void {
    this.disposeDeclaredPeerWatches();
    const manifest = this.loadConduitPeersManifest();
    const watch = manifest?.peers?.watch;
    if (!watch?.length) return;
    this.validateDeclaredPeerNames(watch.map(w => w.module));
    const edgeByModule = mergePeerEdges(watch);
    // Watch both edges and replay every event in order: a rising-only peer must be
    // recorded as down before its next rise can fire, and a down/up pair that lands
    // inside one debounce window must not collapse into "still up".
    const pending: [string, boolean][] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      const { fire, next } = replayPeerEvents(
        this._lastPeerBatchStates,
        pending.splice(0),
        edgeByModule,
      );
      this._lastPeerBatchStates = next;
      for (const [mod, s] of fire) {
        // overrides often start async work: a failure there is logged, never unhandled
        const report = (err: unknown) =>
          ConduitGrpcSdk.Logger.error(
            `Peer update for "${mod}" failed: ${(err as Error)?.message ?? err}`,
          );
        try {
          const result: unknown = this.onDeclaredPeerConnectionUpdate(mod, s);
          if (result instanceof Promise) result.catch(report);
        } catch (err) {
          report(err);
        }
      }
    };
    const disposers = Object.keys(edgeByModule).map(mod =>
      this.grpcSdk.watchPeer(
        mod,
        serving => {
          pending.push([mod, serving]);
          if (timer) clearTimeout(timer);
          timer = setTimeout(flush, 100);
        },
        { edge: 'both', syncInitialState: true },
      ),
    );
    this._declaredPeerWatchDisposers.push(() => {
      for (const d of disposers) d();
      if (timer) clearTimeout(timer);
      timer = null;
      pending.length = 0;
    });
  }

  protected disposeDeclaredPeerWatches(): void {
    for (const d of this._declaredPeerWatchDisposers) {
      d();
    }
    this._declaredPeerWatchDisposers = [];
    this._lastPeerBatchStates = {};
  }

  protected onDeclaredPeerConnectionUpdate(
    _moduleName: string,
    _serving: boolean,
  ): void {}

  async createGrpcServer() {
    this.grpcServer = new GrpcServer(this._port);
    this._port = (await this.grpcServer.createNewServer()).toString();
    this.grpcServer.setCallGate(() => this.callRejection());
  }

  async startGrpcServer() {
    if (this.service) {
      this._serviceName = this.service.protoDescription.substring(
        this.service.protoDescription.indexOf('.') + 1,
      );
      await this.grpcServer.addService(
        this.service.protoPath,
        this.service.protoDescription,
        this.service.functions,
      );
    }
    RoutingManager.grpcSdk = this.grpcSdk;
    RoutingManager.ClientController = new RoutingController();
    RoutingManager.AdminController = new RoutingController();
    await this.addHealthCheckService();
    await this.addModuleService();
    await this.grpcServer.start();
    ConduitGrpcSdk.Logger.log('gRPC server listening on ' + this._port);
  }

  /** One change at a time: each is merged onto what the one before it left. */
  async setConfig(
    call: GrpcRequest<SetConfigRequest>,
    callback: GrpcResponse<SetConfigResponse>,
  ) {
    const change = this._configChange.then(() => this.changeConfig(call, callback));
    this._configChange = change.catch(() => {});
    await change;
    await this._drainConfigQueue().catch(e =>
      ConduitGrpcSdk.Logger.error(
        `Could not apply the new config of ${this.name}: ${(e as Error).message}`,
      ),
    );
  }

  private async changeConfig(
    call: GrpcRequest<SetConfigRequest>,
    callback: GrpcResponse<SetConfigResponse>,
  ) {
    try {
      if (!this.config) {
        return callback({
          code: status.INVALID_ARGUMENT,
          message: 'Module is not configurable',
        });
      }
      let config = JSON.parse(call.request.newConfig);
      const previousConfig = this.config.getProperties();
      config = merge(previousConfig, config);
      config = restoreRedactedSecrets(config, previousConfig, this.configSchema);
      config = await this.preConfig(config);
      try {
        this.config.load(config).validate({
          allowed: 'warn',
        });
        config = this.config.getProperties();
      } catch (e) {
        (this.config as unknown) = convict(this.configSchema!);
        this.config.load(previousConfig);
        return callback({
          code: status.INVALID_ARGUMENT,
          message: 'Invalid configuration values: ' + (e as Error).message,
        });
      }
      const configJson = JSON.stringify(config);
      this._pendingConfigUpdates.push(configJson);
      // before the answer: the next change may be sent to another instance
      this.grpcSdk.bus?.publish(kebabCase(this.name) + ':config:update', configJson);
      return callback(null, { updatedConfig: configJson });
    } catch (e) {
      return callback({ code: status.INTERNAL, message: (e as Error).message });
    }
  }

  /** Used to update the module's configuration on initial Redis/DB reconciliation. */
  async handleConfigSyncUpdate() {
    if (!this.config) return;
    this.grpcSdk.bus!.subscribe(
      `${kebabCase(this.name)}:config:update`,
      async (message: string) => {
        // Right away and not when the queue reaches it: the next change here is merged
        // onto this config, and without it would set back that of the other instance.
        if (this._configInitialized) this.adoptConfig(message);
        this._pendingConfigUpdates.push(message);
        await this._drainConfigQueue();
      },
    );
  }

  private adoptConfig(message: string) {
    const parsed = parseBusJson(message);
    if (!parsed.ok) return; // reported when the queue reaches it
    try {
      this.config!.load(parsed.value as Partial<T>);
    } catch (e) {
      ConduitGrpcSdk.Logger.error(
        `Could not load a config update of ${this.name}: ${(e as Error).message}`,
      );
    }
  }

  /** Serializes config updates; waits for initial lifecycle before draining. */
  private async _drainConfigQueue() {
    if (!this._configInitialized || this._processingConfig) return;
    this._processingConfig = true;
    try {
      while (this._pendingConfigUpdates.length > 0) {
        const message = this._pendingConfigUpdates.shift()!;
        const parsed = parseBusJson(message);
        if (!parsed.ok) {
          ConduitGrpcSdk.Logger.error(
            `Dropping malformed config update for ${this.name}: ${parsed.error}`,
          );
          continue;
        }
        ConfigController.getInstance().config = await this.preConfig(parsed.value as T);
        await this.onConfig();
      }
    } finally {
      this._processingConfig = false;
    }
  }

  private async preRegisterLifecycle(): Promise<void> {
    await this.createGrpcServer();
    this._moduleState = ModuleLifecycleStage.PRE_SERVER_START;
    await this.preServerStart();
    await this.grpcSdk.initializeEventBus();
    this.installBusReplayListeners();
    await this.handleConfigSyncUpdate();
    await this.registerMetrics();
    await this.startGrpcServer();
    this._moduleState = ModuleLifecycleStage.SERVER_STARTED;
    await this.onServerStart();
    await this.initializeMetrics();
    this._moduleState = ModuleLifecycleStage.PRE_REGISTER;
    await this.preRegister();
  }

  private async postRegisterLifecycle(): Promise<void> {
    this._moduleState = ModuleLifecycleStage.POST_REGISTER;
    this.registered = true;
    await this.onRegister();
    if (this.config) {
      const configSchema = this.config.getSchema();

      let config: any = this.config.getProperties();
      config = await this.preConfig(config);

      config = await this.grpcSdk.config.configure(
        config,
        convictConfigParser(configSchema),
        this.configOverride,
      );

      ConfigController.getInstance();
      if (config) {
        const migrated = await this.preConfig(config);
        this.config.load(migrated).validate({
          allowed: 'warn',
        });
        const persistable = this.config.getProperties();
        const reconciled = await reconcileStoredModuleConfig({
          stored: config,
          migrated: persistable,
          configureOverride: next =>
            this.grpcSdk.config.configure(next, convictConfigParser(configSchema), true),
        });
        config = reconciled.config;
        this.config.load(config);
        ConfigController.getInstance().config = this.config.getProperties();
      }
      if (!config || config.active || !config.hasOwnProperty('active'))
        await this.onConfig();
    }
    // what arrived meanwhile is newer than the stored config that was just loaded
    if (this.config) this._pendingConfigUpdates.forEach(json => this.adoptConfig(json));
    this._configInitialized = true;
    await this._drainConfigQueue();
  }
}

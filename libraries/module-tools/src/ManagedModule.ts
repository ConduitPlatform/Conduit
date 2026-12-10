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
import { reconcileStoredModuleConfig } from './utilities/reconcileModuleConfig.js';
import { restoreRedactedSecrets } from './utilities/redactSensitiveConfig.js';
import { mergePeerEdges, replayPeerEvents } from './utilities/peerTransitions.js';
import { RoutingManager } from './routing/index.js';
import { RoutingController } from './routing/RoutingController.js';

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
    await this.grpcSdk.initialize();
    this.initialize(this.serviceAddress, this.servicePort);
    try {
      await this.preRegisterLifecycle();
      await this.grpcSdk.config.registerModule(this.name, this.address, this.healthState);
    } catch (err) {
      ConduitGrpcSdk.Logger.error('Failed to initialize server');
      ConduitGrpcSdk.Logger.error(err as Error);
      process.exit(-1);
    }
    await this.postRegisterLifecycle().catch((err: Error) => {
      ConduitGrpcSdk.Logger.error('Failed to activate module');
      ConduitGrpcSdk.Logger.error(err);
      process.exit(-1);
    });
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
    await Promise.all(peers.map(m => this.grpcSdk.awaitPeer(m)));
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
        this.onDeclaredPeerConnectionUpdate(mod, s);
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

  async setConfig(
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
        callback(null, { updatedConfig: JSON.stringify(config) });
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
      await this._drainConfigQueue();
      this.grpcSdk.bus?.publish(kebabCase(this.name) + ':config:update', configJson);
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
        this._pendingConfigUpdates.push(message);
        await this._drainConfigQueue();
      },
    );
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
    this._configInitialized = true;
    await this._drainConfigQueue();
  }
}

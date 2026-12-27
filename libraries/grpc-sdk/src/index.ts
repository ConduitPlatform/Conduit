import {
  Admin,
  Authentication,
  Authorization,
  Chat,
  Communications,
  Config,
  Core,
  DatabaseProvider,
  EmbeddingsProvider,
  Email,
  PushNotifications,
  Router,
  SMS,
  Storage,
} from './modules/index.js';
import crypto from 'crypto';
import {
  EventBus,
  getJsonEnv,
  RedisManager,
  withRedisKeyPrefix,
  sleep,
  StateManager,
  UserCache,
  SessionRegistry,
} from './utilities/index.js';
import {
  addMiddleware,
  getInterceptors,
  getLogger,
  getMetrics,
  setLogger,
  setMetrics,
} from './utilities/GrpcSdkContext.js';
import { checkModuleHealth, ConduitModule } from './classes/index.js';
import { Client, CompatServiceDefinition } from 'nice-grpc';
import { RE_REGISTERED_EVENT } from './modules/config/index.js';
import type { CoreStatusDetail, ReRegisteredInfo } from './modules/config/index.js';
import { status } from '@grpc/grpc-js';
import {
  AwaitPeerOptions,
  GrpcError,
  HealthCheckStatus,
  PeerWatchBatchOptions,
  PeerWatchOptions,
  PeerWatchSpec,
} from './types/index.js';
import { refreshGrpcToken, signGrpcToken } from './utilities/grpcToken.js';
import { Backoff, LogThrottle } from './utilities/backoff.js';
import { type PeerCheckResult, waitForServingPeer } from './utilities/peerWait.js';
import { SingleFlight } from './utilities/singleFlight.js';
import { isPeerAvailable, planModuleListUpdate } from './utilities/peerAvailability.js';
import { ClusterOptions, RedisOptions } from 'ioredis';
import { IConduitLogger, IConduitMetrics } from './interfaces/index.js';
import {
  ConduitModuleDefinition,
  HealthCheckResponse_ServingStatus,
  HealthDefinition,
  ModuleListResponse_ModuleResponse,
} from './protoUtils/index.js';

type UrlRemap = { [url: string]: string };

// waiting for a peer re-asks it at these intervals (reset when core reports a change)
const PEER_RECHECK_INITIAL_MS = 500;
const PEER_RECHECK_MAX_MS = 2000;
const PEER_CHECK_TIMEOUT_MS = 2500;
const COMMUNICATIONS_LEGACY_MODULES = ['email', 'sms', 'pushNotifications'] as const;

class ConduitGrpcSdk {
  public readonly name: string;
  public readonly instance: string;
  private readonly serverUrl: string;
  private readonly _watchModules: boolean;
  private readonly _core?: Core;
  private readonly _config?: Config;
  private readonly _admin?: Admin;
  private readonly _modules: { [key: string]: ConduitModule<any> } = {};
  private readonly _availableModules: any = {
    router: Router,
    database: DatabaseProvider,
    embeddings: EmbeddingsProvider,
    storage: Storage,
    email: Email,
    pushNotifications: PushNotifications,
    authentication: Authentication,
    authorization: Authorization,
    sms: SMS,
    chat: Chat,
    communications: Communications,
  };
  private _dynamicModules: { [key: string]: CompatServiceDefinition } = {};
  private _eventBus?: EventBus;
  private _stateManager?: StateManager;
  private _userCache?: UserCache;
  private _sessionRegistry?: SessionRegistry;
  private lastSearch: number = Date.now();
  private readonly urlRemap?: UrlRemap;
  private readonly _serviceHealthStatusGetter: () => HealthCheckStatus;
  private readonly _grpcToken?: string;
  private _initialized: boolean = false;
  private readonly _moduleMonitorListeners = new Map<string, Set<(s: boolean) => void>>();
  private readonly _communicationsLegacyConnectionStates = new Map<string, boolean>();
  // what core last reported per module; see isAvailable
  private readonly _moduleServing = new Map<string, boolean>();
  private readonly _recovery = new SingleFlight();
  private _watchingModules = false;
  private _shuttingDown = false;
  private newCoreBackoff = () => new Backoff(250, 2000);
  // overridable for tests
  private peerCheckTimeoutMs = PEER_CHECK_TIMEOUT_MS;
  // a quiet reconnect (see CoreStatusDetail) that takes longer than this is reported
  private quietReconnectMs = 5000;
  private readonly _monitorEpochs = new Map<string, number>();

  constructor(
    serverUrl: string,
    name?: string,
    watchModules = true,
    logger?: IConduitLogger,
    serviceHealthStatusGetter: () => HealthCheckStatus = () => HealthCheckStatus.SERVING,
  ) {
    if (logger) {
      setLogger(logger);
    } else {
      setLogger(console);
    }

    if (!name) {
      this.name = 'module_' + crypto.randomBytes(16).toString('hex');
    } else {
      this.name = name;
    }
    this.instance = this.name.startsWith('module_')
      ? this.name.substring(8)
      : crypto.randomBytes(16).toString('hex');

    this.urlRemap = getJsonEnv<UrlRemap>(
      'URL_REMAP',
      process.env.URL_REMAP,
      stringConf => ({
        '*': stringConf,
      }),
    );

    this.serverUrl = serverUrl;
    this._watchModules = watchModules;
    this._serviceHealthStatusGetter = serviceHealthStatusGetter;
    if (process.env.GRPC_KEY) {
      this._grpcToken = signGrpcToken(this.name, process.env.GRPC_KEY);
    }
  }

  static get Logger() {
    return getLogger();
  }

  static get Sleep() {
    return sleep;
  }

  static get Metrics() {
    return getMetrics();
  }

  static set Metrics(metrics: IConduitMetrics | undefined) {
    setMetrics(metrics);
  }

  static get interceptors() {
    return getInterceptors();
  }

  private _redisManager: RedisManager | null = null;

  get redisManager(): RedisManager {
    if (this._redisManager) {
      return this._redisManager;
    } else {
      throw new Error('Redis not available');
    }
  }

  private _redisDetails?:
    RedisOptions | { nodes: { host: string; port: number }[]; options: ClusterOptions };

  get redisDetails():
    RedisOptions | { nodes: { host: string; port: number }[]; options: ClusterOptions } {
    if (this._redisDetails) {
      return this._redisDetails;
    } else {
      throw new Error('Redis not available');
    }
  }

  get bus(): EventBus | null {
    if (this._eventBus) {
      return this._eventBus;
    } else {
      ConduitGrpcSdk.Logger.warn('Event bus not initialized');
      return null;
    }
  }

  get state(): StateManager | null {
    if (this._stateManager) {
      return this._stateManager;
    } else {
      ConduitGrpcSdk.Logger.warn('State Manager not initialized');
      return null;
    }
  }

  /** Redis-backed user cache. Throws when Redis is not initialized. */
  get userCache(): UserCache {
    if (!this._userCache) {
      this._userCache = new UserCache(this.redisManager);
    }
    return this._userCache;
  }

  /** Redis-backed session registry. Throws when Redis is not initialized. */
  get sessionRegistry(): SessionRegistry {
    if (!this._sessionRegistry) {
      this._sessionRegistry = new SessionRegistry(this.redisManager);
    }
    return this._sessionRegistry;
  }

  get core(): Core {
    return this._core!;
  }

  get config(): Config {
    return this._config!;
  }

  get admin(): Admin {
    return this._admin!;
  }

  get router(): Router | null {
    if (this._modules['router']) {
      return this._modules['router'] as Router;
    } else {
      ConduitGrpcSdk.Logger.warn('Router not up yet!');
      return null;
    }
  }

  get database(): DatabaseProvider | null {
    if (this._modules['database']) {
      return this._modules['database'] as DatabaseProvider;
    } else {
      ConduitGrpcSdk.Logger.warn('Database provider not up yet!');
      return null;
    }
  }

  get databaseProvider(): DatabaseProvider | null {
    return this.database;
  }

  get embeddings(): EmbeddingsProvider | null {
    if (this._modules['embeddings']) {
      return this._modules['embeddings'] as EmbeddingsProvider;
    } else {
      ConduitGrpcSdk.Logger.warn('Embeddings provider not up yet!');
      return null;
    }
  }

  get storage(): Storage | null {
    if (this._modules['storage']) {
      return this._modules['storage'] as Storage;
    } else {
      ConduitGrpcSdk.Logger.warn('Storage module not up yet!');
      return null;
    }
  }

  get emailProvider(): Email | null {
    if (this._modules['email']) {
      return this._modules['email'] as Email;
    } else {
      ConduitGrpcSdk.Logger.warn('Email provider not up yet!');
      return null;
    }
  }

  get pushNotifications(): PushNotifications | null {
    if (this._modules['pushNotifications']) {
      return this._modules['pushNotifications'] as PushNotifications;
    } else {
      ConduitGrpcSdk.Logger.warn('Push notifications module not up yet!');
      return null;
    }
  }

  get authentication(): Authentication | null {
    if (this._modules['authentication']) {
      return this._modules['authentication'] as Authentication;
    } else {
      ConduitGrpcSdk.Logger.warn('Authentication module not up yet!');
      return null;
    }
  }

  get authorization(): Authorization | null {
    if (this._modules['authorization']) {
      return this._modules['authorization'] as Authorization;
    } else {
      ConduitGrpcSdk.Logger.warn('Authorization module not up yet!');
      return null;
    }
  }

  get sms(): SMS | null {
    if (this._modules['sms']) {
      return this._modules['sms'] as SMS;
    } else {
      ConduitGrpcSdk.Logger.warn('SMS module not up yet!');
      return null;
    }
  }

  get chat(): Chat | null {
    if (this._modules['chat']) {
      return this._modules['chat'] as Chat;
    } else {
      ConduitGrpcSdk.Logger.warn('Chat module not up yet!');
      return null;
    }
  }

  get grpcToken() {
    return refreshGrpcToken(this._grpcToken);
  }

  public addMiddleware(middleware: any) {
    addMiddleware(middleware);
  }

  async initialize() {
    if (this.name === 'core') {
      return this._initialize();
    }
    (this._core as unknown) = new Core(this.name, this.serverUrl, this._grpcToken);
    await this.connectToCore().catch(() => process.exit(-1));
    this._initialize();
  }

  /**
   * Resolves once core answers SERVING. With a quiet `detail` (see CoreStatusDetail)
   * nothing is logged while that happens promptly: an expected stream recycle ends with
   * a reconnect that takes milliseconds.
   */
  async connectToCore(detail?: CoreStatusDetail) {
    let quiet = detail?.quiet ?? false;
    const goLoud = () => {
      if (!quiet) return;
      quiet = false;
      detail!.onSlow();
      ConduitGrpcSdk.Logger.log('Waiting for Core...');
    };
    if (!quiet) ConduitGrpcSdk.Logger.log('Waiting for Core...');
    const slowTimer = quiet ? setTimeout(goLoud, this.quietReconnectMs) : undefined;
    slowTimer?.unref();
    // a core that is still booting answers NOT_SERVING (or nothing); do not spin on it
    const backoff = this.newCoreBackoff();
    const waitingLog = new LogThrottle(10_000);
    waitingLog.shouldLog(); // the message above is the first
    try {
      while (!this._shuttingDown) {
        try {
          this.core.openConnection();
          const state = await this.core.check();
          if ((state as unknown as HealthCheckStatus) === HealthCheckStatus.SERVING) {
            if (!quiet) ConduitGrpcSdk.Logger.log('Core connection established');
            return;
          }
        } catch (err) {
          if ((err as GrpcError).code === status.PERMISSION_DENIED) {
            ConduitGrpcSdk.Logger.error(err as Error);
            throw err;
          }
        }
        goLoud();
        if (waitingLog.shouldLog()) {
          ConduitGrpcSdk.Logger.log('Still waiting for Core...');
        }
        await sleep(backoff.next());
      }
    } finally {
      clearTimeout(slowTimer);
    }
  }

  /**
   * The module is shutting down: from now on the SDK does not re-register with core,
   * send health probes to it, restart the module-list stream or complain about core.
   * Idempotent. Call it at the start of a graceful shutdown.
   */
  beginShutdown() {
    if (this._shuttingDown) return;
    this._shuttingDown = true;
    this._config?.beginShutdown();
  }

  /** Set by `beginShutdown`: long-running retries of the module's own should stop. */
  get shuttingDown() {
    return this._shuttingDown;
  }

  /**
   * `listener` runs each time core accepted a repeated registration of this module
   * (after the connection to core was re-established, or core answered NOT_FOUND to a
   * health probe), i.e. when core may have lost what the module announced at startup.
   * `replayNeeded` is false when the answering core is one this process has seen before
   * (it keeps what it was told, or repairs it itself), so replaying is optional.
   * A throwing listener is logged.
   * @returns a function that removes the listener
   */
  onReRegistered(listener: (info: ReRegisteredInfo) => void): () => void {
    const emitter = this.config.getModuleWatcher();
    const wrapped = (info: ReRegisteredInfo) => {
      if (this._shuttingDown) return;
      try {
        listener(info);
      } catch (err) {
        ConduitGrpcSdk.Logger.error(err as Error);
      }
    };
    emitter.on(RE_REGISTERED_EVENT, wrapped);
    return () => {
      emitter.off(RE_REGISTERED_EVENT, wrapped);
    };
  }

  watchModules() {
    if (this._watchingModules) return;
    this._watchingModules = true;
    const emitter = this.config.getModuleWatcher();
    emitter.on('serving-modules-update', (modules: ModuleListResponse_ModuleResponse[]) =>
      this.onModuleList(modules, emitter),
    );
    emitter.on('core-status-update', (_status: unknown, detail?: CoreStatusDetail) =>
      this.recoverCoreConnection(detail),
    );
    // after the listeners, so that nothing the stream delivers first is missed
    this.config.watchModules().catch(() => {});
  }

  /**
   * Core went away (the stream to it ended): wait for it, then go through
   * `_initialize` again, which re-registers and reopens the stream. Single-flight, so
   * that repeated notifications do not start parallel waits.
   */
  private recoverCoreConnection(detail?: CoreStatusDetail) {
    if (this._shuttingDown || !this._recovery.acquire()) return;
    this.connectToCore(detail)
      .then(() => {
        this._recovery.release();
        this._initialize();
      })
      .catch(() => {
        // connectToCore only gives up on PERMISSION_DENIED
        if (!this._shuttingDown) process.exit(-1);
      });
  }

  private onModuleList(
    modules: ModuleListResponse_ModuleResponse[],
    emitter: ReturnType<Config['getModuleWatcher']>,
  ) {
    const actions = planModuleListUpdate({
      list: modules,
      self: this.name,
      ignore: new Set<string>(COMMUNICATIONS_LEGACY_MODULES),
      clients: this._modules,
      flags: this._moduleServing,
      resolveUrl: url => this.resolveModuleUrl(url),
    });
    for (const action of actions) {
      // a peer that is not serving, or not listed, keeps its client: the channel
      // reconnects by itself, and closing it is what left dead clients behind
      if (action.connectUrl !== undefined) {
        this.createModuleClient(action.name, action.connectUrl);
      }
      this._moduleServing.set(action.name, action.serving);
      if (action.emit) {
        emitter.emit(`module-connection-update:${action.name}`, action.serving);
      }
    }
    // keeps its own dedup of events; follows the communications module's state
    // (the communications module itself has no clients to its legacy names)
    const communications = modules.find(m => m.moduleName === 'communications');
    if (this.name === 'communications') return;
    if (communications) {
      this.syncCommunicationsLegacyClients(
        communications.serving,
        emitter,
        communications.url,
      );
    } else if (this._modules['communications']) {
      this.syncCommunicationsLegacyClients(false, emitter);
    }
  }

  /**
   * What a new watcher starts from: core's last report when there is one (the same
   * source its later events come from), else a health check of the peer.
   */
  private async currentPeerState(moduleName: string): Promise<boolean> {
    if (this._moduleServing.has(moduleName)) return this.isAvailable(moduleName);
    const res = await this._modules[moduleName]?.healthClient?.check({});
    return res?.status === HealthCheckResponse_ServingStatus.SERVING;
  }

  monitorModule(
    moduleName: string,
    callback: (serving: boolean) => void,
    wait: boolean = true,
  ) {
    const epoch = this._monitorEpochs.get(moduleName) ?? 0;
    const waitPromise = wait ? this.waitForExistence(moduleName) : Promise.resolve();
    waitPromise
      .then(() => this.currentPeerState(moduleName))
      .then(serving => {
        callback(serving);
      })
      .catch(() => {
        callback(false);
      })
      .then(() => {
        // unmonitorModule was called while we were waiting
        if ((this._monitorEpochs.get(moduleName) ?? 0) !== epoch) return;
        const emitter = this.config.getModuleWatcher();
        const event = `module-connection-update:${moduleName}`;
        emitter.on(event, callback);
        let set = this._moduleMonitorListeners.get(moduleName);
        if (!set) {
          set = new Set();
          this._moduleMonitorListeners.set(moduleName, set);
        }
        set.add(callback);
      })
      .catch(err => ConduitGrpcSdk.Logger.error(err));
  }

  unmonitorModule(moduleName: string) {
    this._monitorEpochs.set(moduleName, (this._monitorEpochs.get(moduleName) ?? 0) + 1);
    const emitter = this.config.getModuleWatcher();
    const event = `module-connection-update:${moduleName}`;
    const set = this._moduleMonitorListeners.get(moduleName);
    if (set) {
      for (const cb of set) {
        emitter.off(event, cb);
      }
      this._moduleMonitorListeners.delete(moduleName);
    }
  }

  async awaitPeer(moduleName: string, options?: AwaitPeerOptions): Promise<void> {
    const onlyIfServing = options?.onlyIfServing ?? true;
    // waiting for a serving peer always asks the peer itself, even when core's flag is up
    if (!onlyIfServing && this.peerReady(moduleName, onlyIfServing)) return;
    if (options?.timeoutMs != null) {
      const timeoutMs = options.timeoutMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const wait = this.listenForPeer(moduleName, onlyIfServing);
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new GrpcError(
                status.DEADLINE_EXCEEDED,
                `awaitPeer(${moduleName}) timed out after ${timeoutMs}ms`,
              ),
            ),
          timeoutMs,
        );
      });
      try {
        await Promise.race([wait.promise, timeout]);
      } finally {
        clearTimeout(timer);
        wait.cancel();
      }
      return;
    }
    await this.waitForExistence(moduleName, onlyIfServing);
  }

  watchPeer(
    moduleName: string,
    handler: (serving: boolean) => void,
    options?: PeerWatchOptions,
  ): () => void {
    const edge = options?.edge ?? 'both';
    const dedupe = options?.dedupe ?? (edge === 'rising' || edge === 'falling');
    let last: boolean | undefined;
    const event = `module-connection-update:${moduleName}`;
    const emitter = this.config.getModuleWatcher();

    const listener = (serving: boolean) => {
      if (dedupe && last === serving) return;
      let fire = false;
      if (edge === 'both') {
        fire = true;
      } else if (edge === 'rising') {
        fire = serving === true && last !== true;
      } else {
        fire = serving === false && last !== false;
      }
      last = serving;
      if (fire) handler(serving);
    };

    let attached = false;
    let disposed = false;
    const attach = () => {
      // disposed while the initial state was being read: nothing may stay attached
      if (attached || disposed) return;
      attached = true;
      emitter.on(event, listener);
    };

    if (options?.syncInitialState !== false) {
      this.currentPeerState(moduleName)
        .then(serving => {
          last = serving;
          let fire = false;
          if (edge === 'both') fire = true;
          else if (edge === 'rising') fire = serving === true;
          else fire = serving === false;
          if (fire && !disposed) handler(serving);
        })
        .catch(() => {
          last = false;
          if ((edge === 'both' || edge === 'falling') && !disposed) handler(false);
        })
        .finally(() => attach())
        .catch(err => ConduitGrpcSdk.Logger.error(err));
    } else {
      attach();
    }

    return () => {
      disposed = true;
      emitter.off(event, listener);
    };
  }

  /**
   * Runs the callback once the peer is up. Core can report a peer before its address
   * resolves everywhere, so the first call to it can fail: with `retry` a callback that
   * fails runs again, after longer and longer delays, until it succeeds or is disposed.
   */
  oncePeerUp(
    moduleName: string,
    callback: () => void | Promise<void>,
    options?: { retry?: boolean },
  ): () => void {
    let up = false;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const backoff = new Backoff(1_000, 30_000);
    const run = () => {
      Promise.resolve()
        .then(callback)
        .catch(err => {
          ConduitGrpcSdk.Logger.error(err);
          if (options?.retry && !disposed) timer = setTimeout(run, backoff.next());
        });
    };
    const dispose = this.watchPeer(
      moduleName,
      () => {
        if (up || disposed) return;
        up = true;
        dispose();
        run();
      },
      { edge: 'rising', syncInitialState: true },
    );
    return () => {
      disposed = true;
      clearTimeout(timer);
      dispose();
    };
  }

  getKnownModuleNames(): string[] {
    return Object.keys(this._availableModules);
  }

  watchPeers(
    specs: PeerWatchSpec[],
    handler: (statuses: Record<string, boolean>) => void,
    options?: PeerWatchBatchOptions,
  ): () => void {
    if (specs.length === 0) {
      return () => {};
    }
    const debounceMs = options?.debounceMs ?? 100;
    const syncInitial = options?.syncInitialState !== false;
    const statuses: Record<string, boolean> = {};
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      handler({ ...statuses });
    };
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(flush, debounceMs);
    };

    const disposers = specs.map(spec =>
      this.watchPeer(
        spec.module,
        serving => {
          statuses[spec.module] = serving;
          schedule();
        },
        { edge: spec.edge ?? 'both', syncInitialState: syncInitial },
      ),
    );

    return () => {
      for (const d of disposers) {
        d();
      }
      if (timer) clearTimeout(timer);
    };
  }

  initializeEventBus(): Promise<EventBus> {
    let promise = Promise.resolve();
    if (process.env.REDIS_CONFIG) {
      this._redisDetails = getJsonEnv('REDIS_CONFIG');
    } else if (process.env.REDIS_HOST && process.env.REDIS_PORT) {
      this._redisDetails = {
        host: process.env.REDIS_HOST!,
        port: parseInt(process.env.REDIS_PORT!, 10),
        db: parseInt(process.env.REDIS_DB!, 10) || 0,
        ...(process.env.REDIS_USERNAME ? { username: process.env.REDIS_USERNAME } : {}),
        ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
      };
    } else {
      promise = promise
        .then(() => this.config.getRedisDetails())
        .then(r => {
          if (r.standalone) {
            this._redisDetails = r.standalone;
          } else {
            this._redisDetails = r.cluster!;
          }
        });
    }
    return promise
      .then(() => {
        // Stored in the details Core serves, so modules inherit the prefix.
        this._redisDetails = withRedisKeyPrefix(
          this._redisDetails!,
          process.env.REDIS_KEY_PREFIX,
        );
        if (this._redisDetails!.hasOwnProperty('nodes')) {
          this._redisManager = new RedisManager(this._redisDetails);
        } else {
          const redisHost = (this._redisDetails as RedisOptions).host;
          this._redisManager = new RedisManager({
            ...this._redisDetails,
            host: redisHost,
          });
        }
        this._eventBus = new EventBus(this._redisManager);
        this._stateManager = new StateManager(this._redisManager, this.name);
        return this._eventBus;
      })
      .catch((err: Error) => {
        ConduitGrpcSdk.Logger.error('Failed to initialize event bus');
        throw err;
      });
  }

  /**
   * Gets all the registered modules from the config and creates clients for them.
   * This will only work on known modules, since the primary usage for the sdk is internal
   */
  initializeModules() {
    return this._config!.moduleList()
      .then(r => {
        const emitter = this.config.getModuleWatcher();
        this.lastSearch = Date.now();
        r.forEach(m => {
          // a module has no client to itself (it would also make it look like a replica)
          if (m.moduleName === this.name) return;
          // an existing client that was closed because its module is not serving stays closed
          this.createModuleClient(m.moduleName, m.url, m.serving);
          this.updateModuleHealth(m.moduleName, m.serving);
          if (m.moduleName === 'communications') {
            this.syncCommunicationsLegacyClients(m.serving, emitter, m.url);
          }
        });
        return 'ok';
      })
      .catch(err => {
        if (err.code !== 5) {
          ConduitGrpcSdk.Logger.error(err);
        }
      });
  }

  /**
   * Records core's report on a module and tells the listeners of
   * `module-connection-update:<name>`. Core's service monitor calls this on its own
   * instance; every instance's module-list handler records the same way.
   */
  updateModuleHealth(moduleName: string, serving: boolean) {
    this._moduleServing.set(moduleName, serving);
    const emitter = this.config.getModuleWatcher();
    emitter.emit(`module-connection-update:${moduleName}`, serving);
  }

  /**
   * @param reopen whether an existing client that is closed, or that points at a
   * different address, may be (re)connected. Pass false for a module that is not
   * serving, so that a client closed for that reason stays closed.
   */
  createModuleClient(moduleName: string, moduleUrl: string, reopen: boolean = true) {
    moduleUrl = this.resolveModuleUrl(moduleUrl);
    const existing = this._modules[moduleName];
    if (existing) {
      // the connection was closed (e.g. service monitor gave up reviving it) or the
      // module re-registered at a new address; (re)connect to the registered one
      if (existing.reconnectIfStale(moduleUrl, reopen)) {
        ConduitGrpcSdk.Logger.info(`Reopening gRPC client for ${moduleName}`);
      }
      if (moduleName === 'communications') {
        this.createCommunicationsLegacyClients(moduleUrl);
      }
      return;
    }
    if (this._availableModules[moduleName]) {
      ConduitGrpcSdk.Logger.info(`Creating gRPC client for ${moduleName}`);
      this._modules[moduleName] = new this._availableModules[moduleName](
        this.name,
        moduleUrl,
        this._grpcToken,
      );
      if (moduleName === 'authentication') {
        (this._modules[moduleName] as Authentication).attachUserCache(() =>
          this._redisManager ? this.userCache : undefined,
        );
      }
    } else if (this._dynamicModules[moduleName]) {
      ConduitGrpcSdk.Logger.info(`Creating gRPC client for ${moduleName}`);
      this._modules[moduleName] = new ConduitModule(
        this.name,
        moduleName,
        moduleUrl,
        this._grpcToken,
      );
      this._modules[moduleName].initializeClient(this._dynamicModules[moduleName]);
    } else {
      // when the module is not "preloaded" by the sdk, and is not a dynamic module,
      // we create a generic module using the ConduitModuleDefinitions
      this._modules[moduleName] = new ConduitModule(
        this.name,
        moduleName,
        moduleUrl,
        this._grpcToken,
      );
      this._modules[moduleName].initializeClient(ConduitModuleDefinition);
    }

    if (moduleName === 'communications') {
      this.createCommunicationsLegacyClients(moduleUrl);
    }
  }

  private resolveModuleUrl(moduleUrl: string) {
    return (
      this.urlRemap?.[moduleUrl] ??
      (this.urlRemap?.['*']
        ? `${this.urlRemap['*']}:${moduleUrl.split(':')[1]}`
        : moduleUrl)
    );
  }

  private createCommunicationsLegacyClients(moduleUrl: string) {
    for (const legacyModule of COMMUNICATIONS_LEGACY_MODULES) {
      if (!this._modules[legacyModule] && this._availableModules[legacyModule]) {
        ConduitGrpcSdk.Logger.info(`Creating gRPC client for ${legacyModule}`);
        this._modules[legacyModule] = new this._availableModules[legacyModule](
          this.name,
          moduleUrl,
          this._grpcToken,
        );
      }
    }
  }

  private syncCommunicationsLegacyClients(
    serving: boolean,
    emitter: ReturnType<Config['getModuleWatcher']>,
    moduleUrl?: string,
  ) {
    const url = serving && moduleUrl ? this.resolveModuleUrl(moduleUrl) : undefined;
    if (url) {
      this.createCommunicationsLegacyClients(url);
    }
    for (const legacyModule of COMMUNICATIONS_LEGACY_MODULES) {
      // like any peer, the legacy clients are never closed because the module is down
      if (serving) {
        // follow an address change of the communications module, like its own client
        if (url) this._modules[legacyModule]?.reconnectIfStale(url);
        else this._modules[legacyModule]?.openConnection();
      }
      this._moduleServing.set(legacyModule, serving);
      if (this._communicationsLegacyConnectionStates.get(legacyModule) !== serving) {
        this._communicationsLegacyConnectionStates.set(legacyModule, serving);
        emitter.emit(`module-connection-update:${legacyModule}`, serving);
      }
    }
  }

  isModuleUp(moduleName: string, moduleUrl: string, service: string = '') {
    return checkModuleHealth(moduleName, moduleUrl, service, this._grpcToken);
  }

  moduleClient(name: string, type: CompatServiceDefinition): void {
    this._dynamicModules[name] = type;
  }

  getModule<T extends CompatServiceDefinition>(
    name: string,
  ): ConduitModule<T> | undefined {
    return this._modules[name];
  }

  getServiceClient<T extends CompatServiceDefinition>(
    name: string,
  ): Client<T> | undefined {
    return this._modules[name]?.client;
  }

  getModuleClient(name: string): Client<ConduitModuleDefinition> | undefined {
    return this._modules[name]?.moduleClient;
  }

  getHealthClient<T extends CompatServiceDefinition>(
    name: string,
  ): Client<typeof HealthDefinition> | undefined {
    return this._modules[name]?.healthClient;
  }

  /**
   * A client exists, it is not closed, and core reports the module as serving. Until
   * core has reported on a module (clients made directly with `createModuleClient`),
   * the state of the channel decides.
   */
  isAvailable(moduleName: string) {
    return isPeerAvailable(
      this._modules[moduleName],
      this._moduleServing.get(moduleName),
    );
  }

  private peerReady(moduleName: string, onlyIfServing: boolean) {
    if (onlyIfServing) return this.isAvailable(moduleName);
    const client = this._modules[moduleName];
    return !!client && !client.closed;
  }

  /**
   * Resolves once the peer is ready. For a serving peer that means core's flag AND the
   * peer's own health check (see waitForServingPeer); otherwise the client exists.
   */
  private listenForPeer(moduleName: string, onlyIfServing: boolean) {
    const emitter = this.config.getModuleWatcher();
    const event = `module-connection-update:${moduleName}`;
    if (onlyIfServing) {
      const backoff = new Backoff(PEER_RECHECK_INITIAL_MS, PEER_RECHECK_MAX_MS);
      return waitForServingPeer({
        flagUp: () => this.isAvailable(moduleName),
        onFlagChange: listener => {
          emitter.on(event, listener);
          return () => emitter.removeListener(event, listener);
        },
        check: signal => this.checkPeerDirectly(moduleName, signal),
        nextDelayMs: () => backoff.next(),
        resetDelay: () => backoff.reset(),
      });
    }
    if (this.peerReady(moduleName, onlyIfServing)) {
      return { promise: Promise.resolve(true), cancel: () => {} };
    }
    const listener = () => {
      emitter.removeListener(event, listener);
      resolve(true);
    };
    let resolve!: (value: boolean) => void;
    const promise = new Promise<boolean>(r => {
      resolve = r;
    });
    emitter.on(event, listener);
    return { promise, cancel: () => emitter.removeListener(event, listener) };
  }

  /**
   * Asks the peer itself (health service ""), over the peer's own client. "" is the
   * module's functional state, the same thing core polls: UNKNOWN until it has
   * registered, NOT_SERVING while inactive. A peer that answers UNAVAILABLE is
   * starting or restarting.
   */
  private async checkPeerDirectly(
    moduleName: string,
    signal: AbortSignal,
  ): Promise<PeerCheckResult> {
    const healthClient = this._modules[moduleName]?.healthClient;
    if (!healthClient) return 'unreachable';
    // AbortSignal.any needs Node 20.3 and the package declares >=20
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, this.peerCheckTimeoutMs);
    try {
      const res = await healthClient.check(
        { service: '' },
        { signal: controller.signal },
      );
      return res.status === HealthCheckResponse_ServingStatus.SERVING
        ? 'serving'
        : 'not-serving';
    } catch (err) {
      return (err as { code?: number })?.code === status.UNIMPLEMENTED
        ? 'unimplemented'
        : 'unreachable';
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }

  async waitForExistence(moduleName: string, onlyIfServing: boolean = true) {
    return this.listenForPeer(moduleName, onlyIfServing).promise;
  }

  /**
   * @returns a function that cancels the wait
   */
  onceModuleUp(moduleName: string, callback: () => void): () => void {
    const wait = this.listenForPeer(moduleName, true);
    wait.promise.then(() => callback()).catch(err => ConduitGrpcSdk.Logger.error(err));
    return wait.cancel;
  }

  onceModuleDown(moduleName: string, callback: () => void) {
    const emitter = this.config.getModuleWatcher();
    emitter.once(`module-connection-update:${moduleName}`, (serving: boolean) =>
      serving ? null : callback(),
    );
  }

  /**
   * Used to refresh all modules to check for new registrations
   * @param force If true will check for new modules no matter the interval
   */
  async refreshModules(force?: boolean) {
    if (this.lastSearch < Date.now() - 3000 || force) {
      return this.initializeModules();
    }
    return 'ok';
  }

  private _initialize() {
    if (this._shuttingDown) return;
    if (this._initialized) {
      this._config?.openConnection();
      this._admin?.openConnection();
      // core may have lost our registration: repeat it before the stream is reopened
      this.config
        .reRegister()
        .then(() => this.config.watchModules())
        .catch(err => ConduitGrpcSdk.Logger.error(err));
      return;
    }
    (this._config as unknown) = new Config(
      this.name,
      this.serverUrl,
      this._serviceHealthStatusGetter,
      this._grpcToken,
    );
    (this._admin as unknown) = new Admin(this.name, this.serverUrl, this._grpcToken);
    if (this.name !== 'core') {
      this.initializeModules().then();
    }
    if (this._watchModules) {
      this.watchModules();
    }
    this._initialized = true;
  }
}

export { ConduitGrpcSdk };
export type { CountDocumentsOptions } from './modules/database/index.js';
export type { FindManyOptions, FindOneOptions } from './modules/database/types.js';
export * from './interfaces/index.js';
export {
  UserCache,
  SessionRegistry,
  USER_CACHE_PREFIX,
  USER_CACHE_TTL_MS,
  SESSION_REGISTRY_PREFIX,
} from './utilities/index.js';
export { isLockContention } from './utilities/StateManager.js';
export type { ConsumeKeyResult } from './utilities/StateManager.js';
export * from './utilities/errors.js';
export { refreshGrpcToken } from './utilities/grpcToken.js';
export type { SessionRegistryData } from './utilities/SessionRegistry.js';
export * from './classes/index.js';
export * from './modules/index.js';
export * from './constants/index.js';
export * from './types/index.js';
export * from './protoUtils/authentication.js';
export * from './protoUtils/authorization.js';
export * from './protoUtils/chat.js';
export * from './protoUtils/communications.js';
export * from './protoUtils/core.js';
export * from './protoUtils/database.js';
export * from './protoUtils/grpc_health_check.js';
export * from './protoUtils/module.js';
export * from './protoUtils/router.js';
export * from './protoUtils/storage.js';
// Embeddings proto VectorCapabilities/QueueCounts collide with the public SDK types.
export {
  BackfillMutationResponse,
  BackfillRun,
  CancelBackfillRequest,
  DeleteEmbeddingConfigRequest,
  DeleteEmbeddingConfigResponse,
  EmbeddingConfig,
  EmbeddingsProviderDefinition,
  GetBackfillRequest,
  GetCapabilitiesRequest,
  GetCapabilitiesResponse,
  GetConfigsRequest,
  GetConfigsResponse,
  GetStatusRequest,
  GetStatusResponse,
  ListBackfillsRequest,
  ListBackfillsResponse,
  ResumeBackfillRequest,
  SemanticSearchHit,
  SemanticSearchRequest,
  SemanticSearchResponse,
  StartBackfillRequest,
  StartBackfillResponse,
  UpsertConfigRequest,
  UpsertConfigResponse,
} from './protoUtils/embeddings.js';
export * from '@grpc/grpc-js';

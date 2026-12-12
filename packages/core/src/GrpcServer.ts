import {
  ConduitGrpcSdk,
  GrpcCallback,
  GrpcRequest,
  HealthCheckStatus,
} from '@conduitplatform/grpc-sdk';
import {
  GrpcServer as ConduitGrpcServer,
  initializeSdk,
} from '@conduitplatform/module-tools';
import AdminModule from './admin/AdminModule.js';
import { EventEmitter } from 'events';
import path from 'path';
import AppConfigSchema from './config/index.js';
import CoreConfigSchema from './config/config.js';
import { ServerWritableStream } from '@grpc/grpc-js';
import ConfigManager from './ConfigManager.js';
import { retryUntilSuccess, RetryStoppedError } from './utils/retryUntilSuccess.js';
import { initializeDatabaseModels } from './utils/initializeDatabaseModels.js';
import { createServingEdgeWakeUp } from './utils/servingEdge.js';
import convict from 'convict';
import { fileURLToPath } from 'node:url';
import { assertSameRpcNames, createGatedHandlers } from './utils/gatedHandlers.js';
import { CONFIG_RPCS } from './utils/rpcNames.js';
import { coreHealthStatus } from './utils/coreHealth.js';
import { createOpenStreams, tryShutdownThenEndStreams } from './utils/openStreams.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export class GrpcServer {
  private readonly server: ConduitGrpcServer;
  private readonly healthWatches =
    createOpenStreams<
      ServerWritableStream<{ service: string }, { status: HealthCheckStatus }>
    >();
  private readonly events: EventEmitter;
  private configManager: any;
  private adminModule: any;

  constructor(
    private readonly core: any,
    private readonly port: number,
  ) {
    this.events = new EventEmitter();
    this.events.setMaxListeners(150);
    // age 0: core does not cut module connections by default (each cut makes every module
    // re-register); GRPC_MAX_CONNECTION_AGE_MS still applies when set
    this.server = new ConduitGrpcServer(this.port.toString(), 0);
    this.server
      .createNewServer(true)
      .then(async port => {
        const _url = '0.0.0.0:' + port.toString();
        // Serve the Config service from the start: a module calling it before core is
        // ready gets UNAVAILABLE (retried by the SDK) instead of UNIMPLEMENTED.
        await this.server.addService(
          path.resolve(__dirname, './core.proto'),
          'conduit.core.Config',
          createGatedHandlers(CONFIG_RPCS, () =>
            this.configManager?.isReady()
              ? this.configManager.configHandlers()
              : undefined,
          ),
        );
        await this.addHealthService();
        this._grpcSdk = initializeSdk(_url, 'core', false, () => {
          return this._serviceHealthState;
        });
        await this._grpcSdk.initialize();
        await this._grpcSdk.initializeEventBus();
        this.configManager = new ConfigManager(this._grpcSdk, this.core);
        this.core.setConfigManager(this.configManager);
        // drift would leave an RPC unreachable (or UNAVAILABLE forever): fail the start
        assertSameRpcNames(CONFIG_RPCS, this.configManager.configHandlers());
        await this.configManager.initialize();
        await this.bootstrapSdkComponents();
        // a signal arrived during bootstrap: the shutdown sequence owns the exit
        if (this.shuttingDown) return;
        this.server.start();
        ConduitGrpcSdk.Logger.log(`gRPC server listening on: ${_url}`);
      })
      .catch(err => {
        ConduitGrpcSdk.Logger.error(err);
        // the shutdown sequence owns the exit code (and failures are expected while the
        // server it is stopping is still being set up)
        if (this.shuttingDown) return;
        process.exit(-1);
      });
  }

  private _grpcSdk: ConduitGrpcSdk;

  get grpcSdk() {
    return this._grpcSdk;
  }

  private _initialized = false;
  private _ready = false;
  private shuttingDown = false;
  private backgroundStopped = false;

  get initialized() {
    return this._initialized;
  }

  /** Core finished bootstrap and registry recovery (what `readiness` reports). */
  isReady(): boolean {
    return this._ready;
  }

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  /**
   * First step of a graceful shutdown: `readiness` (gRPC and HTTP /ready) goes
   * NOT_SERVING so the pod leaves the Service. `""` and `liveness` are unchanged and
   * every RPC is still served.
   */
  beginShutdown() {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    // core's own SDK must not re-register or probe core while it goes away
    this._grpcSdk?.beginShutdown();
    // readiness watchers re-read their status when notified
    this.events.emit('grpc-health-change:Core', this._serviceHealthState);
  }

  /** Stops what writes state in the background; see ConfigManager.stop. */
  stopBackground() {
    this.backgroundStopped = true;
    this.configManager?.stop();
    this.adminModule?.stopBackground();
  }

  tryShutdownGrpc() {
    // the watch streams never end by themselves: without ending them, tryShutdown
    // would wait out its whole budget and be forced
    return tryShutdownThenEndStreams(
      () => this.server.tryShutdown(),
      () => {
        this.healthWatches.endAll();
        this.configManager?.endStreams();
      },
    );
  }

  forceShutdownGrpc() {
    this.server.forceShutdown();
  }

  closeHttp(budgetMs: number): Promise<void> {
    return this.adminModule?.closeHttp(budgetMs) ?? Promise.resolve();
  }

  isGrpcServing(): boolean {
    return this._serviceHealthState === HealthCheckStatus.SERVING;
  }

  get internalGrpc() {
    return this.server;
  }

  get sdk() {
    return this._grpcSdk;
  }

  private _serviceHealthState: HealthCheckStatus = HealthCheckStatus.UNKNOWN;

  private set serviceHealthState(
    state: Exclude<
      HealthCheckStatus,
      HealthCheckStatus.SERVICE_UNKNOWN | HealthCheckStatus.UNKNOWN
    >,
  ) {
    const changed = this._serviceHealthState !== state;
    // assigned first: watchers re-read the state when notified
    this._serviceHealthState = state;
    if (changed) {
      this.events.emit('grpc-health-change:Core', state);
    }
    ConduitGrpcSdk.Metrics?.set(
      'module_health_state',
      state === HealthCheckStatus.SERVING ? 1 : 0,
    );
  }

  private async bootstrapSdkComponents() {
    this.adminModule = new AdminModule(this._grpcSdk, this.configManager, this);
    this.configManager.setAdminModule(this.adminModule);
    this.initializeMetrics();

    await this.configManager.configurePackage(
      'core',
      convict(AppConfigSchema).getProperties(),
      CoreConfigSchema,
    );
    await this.adminModule.initialize(this.server);
    this.configManager.initConfigAdminRoutes();
    await this.adminModule.subscribeToBusEvents();

    this._initialized = true;
    // Modules wait for `""` to be SERVING before they call the Config service, so it
    // waits for registry recovery too (bounded, and started well before this point):
    // otherwise they would call a core whose module list is still being rebuilt.
    await this.configManager.recovered();
    if (this.shuttingDown) return;
    this.configManager.markReady();
    this._ready = true;
    this.serviceHealthState = HealthCheckStatus.SERVING;

    // The database can be registered (e.g. recovered from Redis state) before its
    // address resolves. A failed attempt must not be final: until initializeModels
    // succeeds, the first config sync never runs and every module config call waits
    // out the waitForDbSync timeout.
    this._grpcSdk
      .waitForExistence('database')
      .then(async () => {
        // Skip the rest of the backoff when the database comes back up (a
        // not-serving -> serving transition, not every serving health tick).
        const wakeUp = createServingEdgeWakeUp(
          this._grpcSdk.config.getModuleWatcher(),
          'module-connection-update:database',
          // Whether the database is serving is not known here: it can be registered
          // from recovered state before it is reachable. Starting from "not serving"
          // costs at most one early retry on the first serving health tick.
          false,
        );
        try {
          await initializeDatabaseModels({
            retry: (task, options) =>
              retryUntilSuccess(task, {
                ...options,
                isStopped: () => this.backgroundStopped,
              }),
            initializeModels: () => this.configManager.initializeModels(),
            onReady: () => this.adminModule.handleDatabase(),
            logger: ConduitGrpcSdk.Logger,
            retryNow: wakeUp.retryNow,
          });
        } finally {
          wakeUp.dispose();
        }
      })
      .catch(err => {
        if (err instanceof RetryStoppedError) return;
        ConduitGrpcSdk.Logger.error(err);
      });
  }

  private initializeMetrics() {
    if (process.env['METRICS_PORT']) {
      ConduitGrpcSdk.Metrics?.initializeDefaultMetrics();
    }
  }

  private getServiceHealthState(service: string) {
    return coreHealthStatus(service, {
      ready: this._ready,
      bootstrapState: this._serviceHealthState,
      shuttingDown: this.shuttingDown,
    }) as HealthCheckStatus;
  }

  private addHealthService() {
    return this.server.addService(
      path.resolve(__dirname, './grpc_health_check.proto'),
      'grpc.health.v1.Health',
      {
        Check: this.healthCheck.bind(this),
        Watch: this.healthWatch.bind(this),
      },
      true,
    );
  }

  private healthCheck(
    call: GrpcRequest<{ service: string }>,
    callback: GrpcCallback<{ status: HealthCheckStatus }>,
  ) {
    callback(null, { status: this.getServiceHealthState(call.request.service) });
  }

  private healthWatch(
    call: ServerWritableStream<{ service: string }, { status: HealthCheckStatus }>,
  ) {
    // false: shutdown already ended the streams, the call is ended and must not be written
    if (!this.healthWatches.add(call)) return;
    const service = call.request.service;
    let last = this.getServiceHealthState(service);
    call.write({ status: last });
    // stays open, as the health protocol wants; ended at shutdown
    if (last === HealthCheckStatus.SERVICE_UNKNOWN) return;
    // liveness never changes; the others follow core's state, which changes once
    const listener = () => {
      if (!this.healthWatches.isOpen(call)) {
        this.events.removeListener('grpc-health-change:Core', listener);
        return;
      }
      const status = this.getServiceHealthState(service);
      if (status === last) return;
      last = status;
      call.write({ status });
    };
    this.events.on('grpc-health-change:Core', listener);
    const detach = () => {
      this.healthWatches.remove(call);
      this.events.removeListener('grpc-health-change:Core', listener);
    };
    call.on('cancelled', detach);
    call.on('close', detach);
    call.on('error', detach);
  }
}

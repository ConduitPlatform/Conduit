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
import { retryUntilSuccess } from './utils/retryUntilSuccess.js';
import { initializeDatabaseModels } from './utils/initializeDatabaseModels.js';
import { createServingEdgeWakeUp } from './utils/servingEdge.js';
import convict from 'convict';
import { fileURLToPath } from 'node:url';

const CORE_SERVICES = ['Config', 'Admin'];
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export class GrpcServer {
  private readonly server: ConduitGrpcServer;
  private readonly events: EventEmitter;
  private configManager: any;
  private adminModule: any;

  constructor(
    private readonly core: any,
    private readonly port: number,
  ) {
    this.events = new EventEmitter();
    this.events.setMaxListeners(150);
    this.server = new ConduitGrpcServer(this.port.toString());
    this.server
      .createNewServer(true)
      .then(port => {
        const _url = '0.0.0.0:' + port.toString();
        this._grpcSdk = initializeSdk(_url, 'core', false, () => {
          return this._serviceHealthState;
        });
        this._grpcSdk.initialize().then(async () => {
          await this._grpcSdk.initializeEventBus();
          this.configManager = new ConfigManager(this._grpcSdk, this.core);
          this.core.setConfigManager(this.configManager);
          await this.configManager.initialize(this.server);
          await this.bootstrapSdkComponents();
          this.server.start();
          ConduitGrpcSdk.Logger.log(`gRPC server listening on: ${_url}`);
        });
      })
      .then(() => {
        return this.addHealthService();
      })
      .then()
      .catch(err => {
        ConduitGrpcSdk.Logger.error(err);
        process.exit(-1);
      });
  }

  private _grpcSdk: ConduitGrpcSdk;

  get grpcSdk() {
    return this._grpcSdk;
  }

  private _initialized = false;

  get initialized() {
    return this._initialized;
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
    if (this._serviceHealthState !== state) {
      this.events.emit('grpc-health-change:Core', state);
    }
    this._serviceHealthState = state;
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
            retry: retryUntilSuccess,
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
        ConduitGrpcSdk.Logger.error(err);
      });
  }

  private initializeMetrics() {
    if (process.env['METRICS_PORT']) {
      ConduitGrpcSdk.Metrics?.initializeDefaultMetrics();
    }
  }

  private getServiceHealthState(service: string) {
    service = service.replace('conduit.core.', '');
    if (service && !CORE_SERVICES.includes(service)) {
      return HealthCheckStatus.SERVICE_UNKNOWN;
    }
    return this._serviceHealthState;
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
    const healthState = this.getServiceHealthState(call.request.service);
    if (healthState === HealthCheckStatus.SERVICE_UNKNOWN) {
      call.write({ status: HealthCheckStatus.SERVICE_UNKNOWN });
    } else {
      this.events.on('grpc-health-change:Core', (status: HealthCheckStatus) => {
        call.write({ status });
      });
    }
  }
}

import {
  ConduitGrpcSdk,
  HealthCheckResponse,
  HealthCheckStatus,
} from '@conduitplatform/grpc-sdk';
import { ServiceRegistry } from './ServiceRegistry.js';
import { linearBackoffTimeout } from '@conduitplatform/module-tools';
import { EventEmitter } from 'events';

export class ServiceMonitor {
  private static _instance: ServiceMonitor;
  private readonly moduleHealth: {
    [module: string]: { address: string; timestamp: number; status: HealthCheckStatus };
  } = {};
  private readonly _serviceRegistry = ServiceRegistry.getInstance();
  private monitorIntervalMs = 5000;
  private serviceReconnectionInitMs = 500;
  private serviceReconnectionRetries = 10;
  private readonly _consecutiveFailures: Map<string, number> = new Map();
  private readonly maxConsecutiveFailures = 3;

  private constructor(
    private readonly grpcSdk: ConduitGrpcSdk,
    private readonly moduleRegister: EventEmitter,
  ) {}

  public static getInstance(grpcSdk?: ConduitGrpcSdk, moduleRegister?: EventEmitter) {
    if ((!grpcSdk || !moduleRegister) && !this._instance) {
      throw new Error('ServiceMonitor not initialized');
    }
    if (!this._instance) {
      this._instance = new ServiceMonitor(grpcSdk!, moduleRegister!);
    }
    return this._instance;
  }

  beginMonitors() {
    if (process.env.DEBUG__DISABLE_SERVICE_REMOVAL === 'true') {
      ConduitGrpcSdk.Logger.warn(
        'Service discovery module removal disabled for Debugging!',
      );
    } else {
      const specifiedInterval = parseInt(process.env.SERVICE_MONITOR_INTERVAL_MS ?? '');
      const specifiedRetries = parseInt(process.env.SERVICE_RECONN_RETRIES ?? '');
      const specifiedRetryInit = parseInt(process.env.SERVICE_RECONN_INIT_MS ?? '');
      if (!isNaN(specifiedRetryInit)) this.serviceReconnectionInitMs = specifiedRetryInit;
      if (!isNaN(specifiedInterval)) this.monitorIntervalMs = specifiedInterval;
      if (!isNaN(specifiedRetries)) this.serviceReconnectionRetries = specifiedRetries;
      ConduitGrpcSdk.Logger.log(
        `Service discovery monitoring interval set to ${this.monitorIntervalMs}ms`,
      );
      setInterval(() => {
        this.monitorModules().then();
      }, this.monitorIntervalMs);
    }
  }

  /*
   * Health checks target module service, updating its health state.
   * Any services that do not provide a gRPC health check service are assumed to be healthy.
   * Used by healthCheckRegisteredModules(), reviveService()
   */
  private async healthCheckService(module: string, address: string) {
    this.reopenClosedClient(module, address);
    const healthClient = this.grpcSdk.getHealthClient(module);
    let status = HealthCheckStatus.SERVING;
    if (healthClient) {
      status = await healthClient
        .check({})
        .then((res: HealthCheckResponse) => res.status as unknown as HealthCheckStatus);
    }
    const isRegistered = Object.keys(this.moduleHealth).includes(module);
    if (!isRegistered && status === HealthCheckStatus.SERVICE_UNKNOWN) return;
    this.updateModuleHealth(module, address, status);
    return status;
  }

  /*
   * Core only creates module clients when a module registers. A client closed in
   * the meantime (e.g. a failed revive) would otherwise stay closed for a module
   * that is healthy again, and health checks on it would fail forever.
   */
  private reopenClosedClient(moduleName: string, moduleUrl: string) {
    if (this.grpcSdk.getModule(moduleName)?.closed) {
      this.grpcSdk.createModuleClient(moduleName, moduleUrl);
    }
  }

  handleUnresponsiveModule(
    moduleName: string,
    moduleUrl: string,
    status: HealthCheckStatus,
  ) {
    const isRegistered = Object.keys(this.moduleHealth).includes(moduleName);
    if (!isRegistered && status === HealthCheckStatus.SERVICE_UNKNOWN) {
      ConduitGrpcSdk.Logger.info(
        `SD/health: unresponsive ${moduleName} ${moduleUrl} with no health history`,
      );
      return;
    }

    ConduitGrpcSdk.Logger.log(`SD/health: update ${moduleName} ${moduleUrl} unknown`);
    this.grpcSdk.updateModuleHealth(moduleName, false);
    // Deregister Unresponsive Module
    delete this.moduleHealth[moduleName];
    this._serviceRegistry.removeModule(moduleName);
    this.reviveService(moduleName, moduleUrl);
  }

  updateModuleHealth(
    moduleName: string,
    moduleUrl: string,
    moduleStatus: HealthCheckStatus,
  ) {
    if (moduleStatus === HealthCheckStatus.SERVICE_UNKNOWN) {
      return this.handleUnresponsiveModule(moduleName, moduleUrl, moduleStatus);
    }

    if (moduleStatus === HealthCheckStatus.SERVING) {
      // before the connection-update event below, so that listeners see a live client
      this.reopenClosedClient(moduleName, moduleUrl);
    }

    let module = this._serviceRegistry.getModule(moduleName);
    if (!module) {
      module = {
        address: moduleUrl,
        serving: moduleStatus === HealthCheckStatus.SERVING,
      };
      // ConduitGrpcSdk.Logger.log(
      //   `SD/health: update unregistered module ${moduleName} ${moduleUrl} ${moduleStatus}`,
      // );
      this._serviceRegistry.updateModule(moduleName, module);
    } else {
      const prevStatus = module.serving;
      // ConduitGrpcSdk.Logger.log(
      //   `SD/health: update registered module ${moduleName} ${moduleUrl} to ${moduleStatus} from serving: ${prevStatus}`,
      // );
      module.serving = moduleStatus === HealthCheckStatus.SERVING;
    }
    this.grpcSdk.updateModuleHealth(
      moduleName,
      moduleStatus === HealthCheckStatus.SERVING,
    );
    this._serviceRegistry.updateModule(moduleName, module);
    this.moduleHealth[moduleName] = {
      address: moduleUrl,
      timestamp: Date.now(),
      status: moduleStatus,
    };
  }

  /*
   * Attempt to reconnect to a recently removed module service.
   * Retries using linear backoff.
   */
  private reviveService(name: string, address: string) {
    const onTry = (stop: () => void) => {
      if (Object.keys(this.moduleHealth).includes(name)) {
        stop();
        ConduitGrpcSdk.Logger.log(`SD/health/revive: found healthy ${name} ${address}`);
      } else {
        this.healthCheckService(name, address)
          .then(() => {
            ConduitGrpcSdk.Logger.log(
              `SD/health/revive: check completed ${name} ${address}`,
            );
          })
          .catch(() => {
            ConduitGrpcSdk.Logger.log(
              `SD/health/revive: check failed ${name} ${address}`,
            );
          });
      }
    };
    const onFailure = () => {
      // a check may have succeeded on the last attempt; don't close a healthy module
      if (Object.keys(this.moduleHealth).includes(name)) return;
      this.grpcSdk.getModule(name)?.closeConnection();
      ConduitGrpcSdk.Logger.log(
        `SD/health/revive: check connection closed  ${name} ${address}`,
      );
    };
    linearBackoffTimeout(
      onTry,
      this.serviceReconnectionInitMs,
      this.serviceReconnectionRetries,
      onFailure,
    );
  }

  private async monitorModules() {
    for (const module of this._serviceRegistry.getRegisteredModules()) {
      const registeredModule = this._serviceRegistry.getModule(module);
      if (!registeredModule) continue;
      try {
        await this.healthCheckService(module, registeredModule.address);
        this._consecutiveFailures.delete(module);
      } catch {
        const failures = (this._consecutiveFailures.get(module) ?? 0) + 1;
        this._consecutiveFailures.set(module, failures);
        ConduitGrpcSdk.Logger.warn(
          `SD/health: check threw for ${module} (${failures}/${this.maxConsecutiveFailures})`,
        );
        if (failures >= this.maxConsecutiveFailures) {
          this._consecutiveFailures.delete(module);
          if (this._serviceRegistry.getModule(module)) {
            this.handleUnresponsiveModule(
              module,
              registeredModule.address,
              HealthCheckStatus.SERVICE_UNKNOWN,
            );
          }
        } else {
          const existing = this._serviceRegistry.getModule(module);
          if (existing) {
            existing.serving = false;
            this._serviceRegistry.updateModule(module, existing);
            this.grpcSdk.updateModuleHealth(module, false);
          }
        }
      }
    }
    this.moduleRegister.emit('serving-modules-update');
  }
}

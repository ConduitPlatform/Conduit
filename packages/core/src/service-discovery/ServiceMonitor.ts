import {
  ConduitGrpcSdk,
  HealthCheckResponse,
  HealthCheckStatus,
} from '@conduitplatform/grpc-sdk';
import { ServiceRegistry } from './ServiceRegistry.js';
import { EventEmitter } from 'events';
import { removeModuleFromState } from '../utils/moduleState.js';
import { ModuleHealthTracker } from '../utils/moduleHealthTracker.js';
import { createFailureLogThrottle } from '../utils/failureLogThrottle.js';
import { type CheckOutcome, readMonitorConfig } from '../utils/moduleHealthState.js';
import { createRearmingLoop } from '../utils/rearmingLoop.js';

/*
 * Wires the health tracker (utils/moduleHealthTracker) to the gRPC SDK, the service
 * registry and Redis state. Decisions live in the tracker.
 * - One timer, re-armed after each tick completes: ticks never overlap.
 * - Modules that are down are rechecked with backoff by the same tick; their
 *   clients stay open and they stay in the registry (as not serving) until pruned.
 */
export class ServiceMonitor {
  private static _instance: ServiceMonitor;
  private readonly _serviceRegistry = ServiceRegistry.getInstance();
  private readonly config = readMonitorConfig(process.env);
  private readonly tracker: ModuleHealthTracker;
  private started = false;
  private readonly tickLoop = createRearmingLoop({
    run: async () => {
      try {
        await this.tracker.tick();
      } finally {
        // watchers get the full list on every tick, as a heartbeat
        if (!this.tickLoop.stopped) this.moduleRegister.emit('serving-modules-update');
      }
    },
    intervalMs: this.config.intervalMs,
    onError: error =>
      ConduitGrpcSdk.Logger.error(`SD/health: monitor tick failed: ${describe(error)}`),
  });
  private readonly failureLog = createFailureLogThrottle();

  private constructor(
    private readonly grpcSdk: ConduitGrpcSdk,
    private readonly moduleRegister: EventEmitter,
  ) {
    this.tracker = new ModuleHealthTracker({
      config: this.config,
      modules: {
        get: name => this._serviceRegistry.getModule(name),
        set: (name, module) => this._serviceRegistry.updateModule(name, module),
        delete: name => this._serviceRegistry.removeModule(name),
        names: () => this._serviceRegistry.getRegisteredModules(),
      },
      connect: (name, address) => this.grpcSdk.createModuleClient(name, address),
      check: (name, address, deadlineMs) => this.healthCheck(name, address, deadlineMs),
      publishServing: (name, address, serving, transition) => {
        // on every result (not only transitions): the SDK keeps the flag, and
        // listeners that missed an edge are healed by the next tick
        this.grpcSdk.updateModuleHealth(name, serving);
        if (!transition) return;
        if (transition === 'down') {
          ConduitGrpcSdk.Logger.warn(
            `SD/health: ${name} ${address} is not serving, removed from serving modules`,
          );
        } else {
          ConduitGrpcSdk.Logger.info(`SD/health: ${name} ${address} is serving again`);
        }
        this.moduleRegister.emit('serving-modules-update');
      },
      onPrune: (name, address, silentForMs) => this.prune(name, address, silentForMs),
      onError: (message, error) =>
        ConduitGrpcSdk.Logger.error(`SD/health: ${message}: ${describe(error)}`),
      now: () => Date.now(),
      sleep: ms =>
        new Promise<void>(resolve => {
          setTimeout(resolve, ms).unref();
        }),
    });
  }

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
    if (this.config.disableRemoval) {
      // the checks still run (an adopted module must be able to turn serving); only
      // lowering and pruning are switched off, in the tracker
      ConduitGrpcSdk.Logger.warn(
        'Service discovery module removal disabled for Debugging!',
      );
    }
    if (this.started) return;
    this.started = true;
    ConduitGrpcSdk.Logger.log(
      `Service discovery monitoring interval set to ${this.config.intervalMs}ms`,
    );
    this.tickLoop.start();
  }

  /**
   * Shutdown: no more ticks, and no check result is applied, so nothing lowers or
   * prunes modules or writes state while this core goes away. Final.
   */
  stop() {
    this.tickLoop.stop();
    this.tracker.stop();
  }

  /**
   * A registration, recovery or health probe for a module. It never lowers a serving
   * module directly, and a probe never moves a known module (see ModuleHealthTracker.report).
   */
  reportModule(
    kind: 'register' | 'probe',
    moduleName: string,
    moduleUrl: string,
    status: HealthCheckStatus | undefined,
  ) {
    if (status === undefined) {
      // second-hand news without a status (an older core's bus message): never
      // assume SERVING, let a health check decide
      if (this.tracker.adopt(moduleName, moduleUrl)) {
        ConduitGrpcSdk.Logger.info(
          `SD/health: adopted ${moduleName} ${moduleUrl}, checking it`,
        );
      }
      return;
    }
    if (
      status === HealthCheckStatus.SERVICE_UNKNOWN &&
      !this._serviceRegistry.getModule(moduleName)
    ) {
      ConduitGrpcSdk.Logger.info(
        `SD/health: unresponsive ${moduleName} ${moduleUrl} with no health history`,
      );
      return;
    }
    this.tracker.report(
      kind,
      moduleName,
      moduleUrl,
      status === HealthCheckStatus.SERVING,
    );
  }

  /** A module known from persisted state: not serving until a health check says so. */
  adoptModule(moduleName: string, moduleUrl: string) {
    return this.tracker.adopt(moduleName, moduleUrl);
  }

  moveModule(moduleName: string, moduleUrl: string) {
    this.tracker.moveTo(moduleName, moduleUrl);
  }

  checkModuleNow(moduleName: string) {
    return this.tracker.checkNow(moduleName);
  }

  recentReportsSnapshot() {
    return this.tracker.recentReportsSnapshot();
  }

  forgetRecentReports(snapshot: ReadonlyMap<string, number>) {
    this.tracker.forgetRecentReports(snapshot);
  }

  /*
   * One health check against the module's registered address. Having no client is
   * never SERVING: the client is created from the registry address, and when that
   * does not work the module did not answer. A module that answers NOT_SERVING (or
   * anything but SERVING) is alive: the caller must not treat it as gone.
   */
  private async healthCheck(
    name: string,
    address: string,
    deadlineMs: number,
  ): Promise<CheckOutcome> {
    try {
      // idempotent for an unchanged address (a no-op unless the client is closed or
      // points elsewhere), so the client always follows the registry
      this.grpcSdk.createModuleClient(name, address);
      const healthClient = this.grpcSdk.getHealthClient(name);
      if (!healthClient) {
        ConduitGrpcSdk.Logger.warn(`SD/health: no health client for ${name} ${address}`);
        return 'no-answer';
      }
      const res: HealthCheckResponse = await healthClient.check(
        {},
        { signal: AbortSignal.timeout(deadlineMs) },
      );
      if (this.failureLog.onSuccess(name)) {
        ConduitGrpcSdk.Logger.log(
          `SD/health: ${name} ${address} answers health checks again`,
        );
      }
      return (res.status as unknown as HealthCheckStatus) === HealthCheckStatus.SERVING
        ? 'serving'
        : 'not-serving';
    } catch (error) {
      if (this.failureLog.onFailure(name, Date.now())) {
        ConduitGrpcSdk.Logger.log(
          `SD/health: check failed for ${name} ${address}: ${describe(error)}`,
        );
      }
      return 'no-answer';
    }
  }

  /*
   * The module has not answered for SERVICE_PRUNE_AFTER_MS. Its Redis state
   * entry goes with it (otherwise it would be recovered on the next core start). Its
   * stored config (moduleConfigs.<name>) and admin routes are kept: see the report.
   */
  private prune(name: string, address: string, silentForMs: number) {
    ConduitGrpcSdk.Logger.warn(
      `SD/health: pruning ${name} ${address}, no answer for ${Math.round(
        silentForMs / 1000,
      )}s`,
    );
    this.grpcSdk.getModule(name)?.closeConnection();
    this.grpcSdk.state
      ?.modifyState(async state =>
        // it may have registered again while waiting for the lock
        this._serviceRegistry.getModule(name)
          ? state
          : removeModuleFromState(state, name),
      )
      .catch(error => {
        ConduitGrpcSdk.Logger.error(
          `SD: Failed to remove pruned ${name} from state: ${describe(error)}`,
        );
      });
    this.moduleRegister.emit('serving-modules-update');
  }
}

function describe(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

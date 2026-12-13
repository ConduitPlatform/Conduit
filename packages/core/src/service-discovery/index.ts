import { ModuleListResponse } from '../interfaces/index.js';
import {
  ConduitGrpcSdk,
  GrpcCallback,
  GrpcRequest,
  GrpcResponse,
  HealthCheckStatus,
  Indexable,
} from '@conduitplatform/grpc-sdk';
import { IModuleConfig } from '../interfaces/IModuleConfig.js';
import { ServerWritableStream } from '@grpc/grpc-js';
import { grpcCallbackError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import { EventEmitter } from 'events';
import { randomUUID } from 'node:crypto';
import { ServiceRegistry } from './ServiceRegistry.js';
import { ServiceMonitor } from './ServiceMonitor.js';
import { isEmpty } from 'lodash-es';
import { parseConfigBusMessage } from '../configBus.js';
import { callerOwnsModule, isValidHealthStatus } from './registrationChecks.js';
import { retryUntilSuccess, RetryStoppedError } from '../utils/retryUntilSuccess.js';
import { createRearmingLoop } from '../utils/rearmingLoop.js';
import { upsertModuleInState } from '../utils/moduleState.js';
import { withTimeout } from '../utils/withTimeout.js';
import { subscribeBounded } from '../utils/boundedSubscribe.js';
import { applySyncWrites, reconcileActions } from '../utils/stateReconcile.js';
import { createOpenStreams } from '../utils/openStreams.js';
import { readMonitorConfig } from '../utils/moduleHealthState.js';

// Modules compare it across registrations to tell a restarted or replaced core (which may
// have lost what they announced) from one they already know.
const CORE_INSTANCE_ID = randomUUID();

/*
 * - Multi-instance services are not handled individually (LoadBalancer)
 * - Online Services are recovered on startup
 * - A service is lowered to not serving after SERVICE_MONITOR_FAILURE_THRESHOLD ticks in
 *   a row whose (confirmed) check failed, and raised again by one SERVING result;
 *   registrations and health probes never lower a serving service without a confirmation
 *   (see ModuleHealthTracker), and a probe never moves a known service
 * - Unreachable services stay registered as not serving, with their client open, and
 *   are rechecked with backoff until they are pruned (SERVICE_PRUNE_AFTER_MS of silence).
 *   A service that answers NOT_SERVING is alive: never pruned, never backed off
 * - A service without a usable health client is never considered serving
 */
const STATE_TIMEOUT_MS = 5000;
const RECOVERY_BOUND_MS = 10_000;
const BUS_SUBSCRIBE_TIMEOUT_MS = 5000;
// readiness must not lag long behind Redis coming back
const RECOVERY_MAX_RETRY_DELAY_MS = 5000;

function describe(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export class ServiceDiscovery {
  private readonly moduleRegister: EventEmitter;

  private readonly _serviceRegistry: ServiceRegistry;
  private readonly _serviceMonitor: ServiceMonitor;
  private readonly watchers =
    createOpenStreams<ServerWritableStream<void, ModuleListResponse>>();
  private busSubscribed = false;
  private stateSyncLoop?: ReturnType<typeof createRearmingLoop>;
  private stopped = false;
  private stateSyncFailing = false;
  private readonly stateListeners: ((state: Indexable) => void)[] = [];
  private resolveRecovered!: () => void;
  /** Settles when recovery is done or its bound has passed; never rejects. */
  readonly recovered: Promise<void> = new Promise(resolve => {
    this.resolveRecovered = resolve;
  });

  constructor(private readonly grpcSdk: ConduitGrpcSdk) {
    this.moduleRegister = new EventEmitter();
    this.moduleRegister.setMaxListeners(150);
    this._serviceRegistry = ServiceRegistry.getInstance(grpcSdk);
    this._serviceMonitor = ServiceMonitor.getInstance(grpcSdk, this.moduleRegister);
  }

  getModuleUrlByName(name: string): string | undefined {
    return this._serviceRegistry.getModule(name)?.address;
  }

  /**
   * Starts recovery from the persisted state and, once it is done (or its bound has
   * passed), the monitor and the state sync. `recovered` settles at that point.
   */
  /**
   * Shutdown: the monitor, the state sync and the recovery retries stop, so that
   * nothing lowers or prunes modules or writes Redis state from now on. Modules are not
   * deregistered and the state is left as it is: another core, or this one after a
   * restart, recovers from it. Final.
   */
  stop() {
    this.stopped = true;
    this._serviceMonitor.stop();
    this.stateSyncLoop?.stop();
  }

  beginMonitors() {
    // Running without monitors would leave dead modules marked serving forever, so
    // a failed state read (e.g. Redis unavailable) is retried instead of skipped.
    retryUntilSuccess(() => this.recoverFromState(), {
      maxDelayMs: RECOVERY_MAX_RETRY_DELAY_MS,
      isStopped: () => this.stopped,
      onRetry: (attempt, error, delayMs) =>
        ConduitGrpcSdk.Logger.error(
          `SD: state recovery failed (attempt ${attempt}, retrying in ${delayMs}ms): ${describe(error)}`,
        ),
    })
      .then(() => {
        if (this.stopped) return;
        this._serviceMonitor.beginMonitors();
        this.beginStateSync();
      })
      .catch(error => {
        if (error instanceof RetryStoppedError) return;
        ConduitGrpcSdk.Logger.error(error as Error);
      })
      .finally(() => this.resolveRecovered());
  }

  /** Module recovery is bounded: whatever is still unchecked is left to the monitor. */
  private async recoverFromState() {
    // Subscribe first (and wait for the acknowledgement, bounded): a registration
    // published while the state is being read is not lost. No-op once subscribed.
    await this.subscribeToBus();
    const raw = await withTimeout(
      'reading state',
      async () => this.grpcSdk.state?.getState(),
      STATE_TIMEOUT_MS,
    );
    let modules: IModuleConfig[] = [];
    if (raw && !isEmpty(raw)) {
      try {
        const parsed = JSON.parse(raw) as { modules?: IModuleConfig[] };
        modules = Array.isArray(parsed.modules) ? parsed.modules : [];
      } catch (error) {
        // retrying cannot fix it: carry on with an empty registry
        ConduitGrpcSdk.Logger.error(
          `SD: persisted state is not valid JSON, not recovering modules: ${describe(error)}`,
        );
      }
    }
    // Entries are adopted as "not serving" first, so whatever the bound cuts off is
    // already in the registry and gets checked by the monitor. An entry registered
    // (RPC or bus) since this process started is never touched: adopt() skips it, and
    // a late check result is dropped if the module was re-registered meanwhile.
    const checks: Promise<unknown>[] = [];
    for (const module of modules) {
      if (typeof module?.name !== 'string' || typeof module?.url !== 'string') continue;
      if (!module.name || !module.url) continue;
      if (!this._serviceMonitor.adoptModule(module.name, module.url)) continue;
      ConduitGrpcSdk.Logger.log(`SD: recovering: ${module.name} ${module.url}`);
      checks.push(this._serviceMonitor.checkModuleNow(module.name).catch(() => {}));
    }
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<'bound'>(resolve => {
      timer = setTimeout(() => resolve('bound'), RECOVERY_BOUND_MS);
      timer.unref();
    });
    const outcome = await Promise.race([Promise.allSettled(checks), bound]);
    clearTimeout(timer);
    if (outcome === 'bound') {
      ConduitGrpcSdk.Logger.warn(
        `SD: recovery bound (${RECOVERY_BOUND_MS}ms) reached, remaining modules are left to the monitor`,
      );
    }
  }

  private async subscribeToBus() {
    if (this.busSubscribed) return;
    // a fixed subscriber id: a retry after a timeout replaces the handler instead of
    // adding a second one
    const acknowledged = await subscribeBounded({
      subscribe: () =>
        this.grpcSdk.bus!.subscribeAck('config', this.onBusMessage, 'service-discovery'),
      timeoutMs: BUS_SUBSCRIBE_TIMEOUT_MS,
      onFailure: error =>
        ConduitGrpcSdk.Logger.warn(
          `SD: bus subscription not acknowledged, recovering anyway: ${describe(error)}`,
        ),
    });
    this.busSubscribed = acknowledged;
  }

  private readonly onBusMessage = (message: string) => {
    const parsed = parseConfigBusMessage(message);
    switch (parsed.kind) {
      case 'unknown':
        ConduitGrpcSdk.Logger.log(`SD: ignoring non-JSON config bus message`);
        return;
      case 'invalid':
        ConduitGrpcSdk.Logger.warn(
          `SD: dropping invalid config bus message: ${parsed.reason}`,
        );
        return;
      case 'module-health':
        this._serviceMonitor.reportModule(
          'probe',
          parsed.name,
          parsed.url,
          parsed.status as HealthCheckStatus,
        );
        return;
      case 'serving-modules-update':
        // another core's registration (a probe has its own type, 'module-health'),
        // so it may move the module like a registration here; one without a status
        // (older core) is only adopted and then checked
        this._serviceMonitor.reportModule(
          'register',
          parsed.name,
          parsed.url,
          parsed.status as HealthCheckStatus | undefined,
        );
        return;
      case 'reconcile':
      case 'config-schema-updated': // the config manager's
      case 'ignore':
        return;
      default: {
        const _exhaustive: never = parsed;
        return _exhaustive;
      }
    }
  };

  /*
   * Anti-entropy: bus messages and state writes are optimisations that can be lost
   * (Redis flush, failover gap, a core that was down). Periodically reconcile this
   * core's registry with Redis. One run at a time; the next is armed after it ends.
   */
  private beginStateSync() {
    const intervalMs = readMonitorConfig(process.env).stateSyncIntervalMs;
    if (intervalMs <= 0 || this.stateSyncLoop || this.stopped) return;
    this.stateSyncLoop = createRearmingLoop({
      run: async () => {
        await this.syncState();
        if (this.stateSyncFailing) {
          ConduitGrpcSdk.Logger.info('SD: state sync recovered');
          this.stateSyncFailing = false;
        }
      },
      intervalMs,
      onError: error => {
        // once per outage, not every interval
        if (this.stopped || this.stateSyncFailing) return;
        this.stateSyncFailing = true;
        ConduitGrpcSdk.Logger.error(`SD: state sync failed: ${describe(error)}`);
      },
    });
    this.stateSyncLoop.start();
  }

  /** Called with the parsed Redis state after every successful sync. */
  onStateSynced(listener: (state: Indexable) => void) {
    this.stateListeners.push(listener);
  }

  async syncState() {
    const raw = await withTimeout(
      'reading state',
      async () => this.grpcSdk.state!.getState(),
      STATE_TIMEOUT_MS,
    );
    let state: Indexable = {};
    if (raw && !isEmpty(raw)) {
      try {
        state = JSON.parse(raw);
      } catch (error) {
        throw new Error(`persisted state is not valid JSON: ${describe(error)}`);
      }
    }
    // shutdown began while the state was being read: no adoption, no write
    if (this.stopped) return;
    // a snapshot, forgotten only once this sync is through: a failed write must not
    // cost the next sync the knowledge of which registrations are fresher than Redis
    const reports = this._serviceMonitor.recentReportsSnapshot();
    const actions = reconcileActions({
      registry: this._serviceRegistry
        .getModuleDetailsList()
        .map(m => ({ name: m.moduleName, address: m.url, serving: m.serving })),
      redis: Array.isArray(state.modules) ? state.modules : [],
      recentlyReported: new Set(reports.keys()),
    });
    for (const action of actions) {
      if (action.type === 'adopt') {
        if (this._serviceMonitor.adoptModule(action.name, action.url)) {
          ConduitGrpcSdk.Logger.info(`SD: sync adopted ${action.name} ${action.url}`);
        }
      } else if (action.type === 'adopt-address') {
        ConduitGrpcSdk.Logger.info(`SD: sync moved ${action.name} to ${action.url}`);
        this._serviceMonitor.moveModule(action.name, action.url);
      }
    }
    const writes = actions.filter(a => a.type === 'write' || a.type === 'write-address');
    if (writes.length > 0 && !this.stopped) {
      await withTimeout(
        'writing state',
        () =>
          this.grpcSdk.state!.modifyState(async existing =>
            applySyncWrites(existing, writes),
          ),
        STATE_TIMEOUT_MS * 2,
      );
      ConduitGrpcSdk.Logger.info(
        `SD: sync repaired state for ${writes.map(w => w.name).join(', ')}`,
      );
    }
    this._serviceMonitor.forgetRecentReports(reports);
    for (const listener of this.stateListeners) {
      try {
        listener(state);
      } catch (error) {
        ConduitGrpcSdk.Logger.error(`SD: state listener failed: ${describe(error)}`);
      }
    }
  }

  /*
   * Used by modules to notify Core regarding changes in their health state.
   * Called on module health change via grpc-sdk.
   */
  moduleHealthProbe(call: any, callback: GrpcResponse<Record<string, never>>) {
    if (!callerOwnsModule(call, call.request.moduleName)) {
      callback(grpcCallbackError(errors.MODULE_NAME_MISMATCH));
      return;
    }
    if (!isValidHealthStatus(call.request.status)) {
      callback(grpcCallbackError(errors.INVALID_MODULE_HEALTH_STATUS));
      return;
    }
    if (!this._serviceRegistry.getModule(call.request.moduleName)) {
      // "I do not know you": the SDK answers by registering again (an older SDK does
      // not; the health check below heals it). The caller's identity was verified
      // above. The module is only adopted as not serving: a probe is not a registration,
      // and a health check on the next tick decides.
      const url = call.request.url;
      if (typeof url === 'string' && url !== '') {
        if (this._serviceMonitor.adoptModule(call.request.moduleName, url)) {
          ConduitGrpcSdk.Logger.info(
            `SD: adopted ${call.request.moduleName} ${url} from its health probe`,
          );
        }
      }
      callback(grpcCallbackError(errors.MODULE_NOT_REGISTERED));
      return;
    }
    ConduitGrpcSdk.Logger.log(
      `SD: received: ${call.request.moduleName} ${call.request.url} ${call.request.status}`,
    );
    this._serviceMonitor.reportModule(
      'probe',
      call.request.moduleName,
      call.request.url,
      call.request.status as HealthCheckStatus,
    );
    this.publishModuleData(
      'module-health',
      call.request.moduleName,
      call.request.url,
      call.request.status,
    );
    callback(null, {});
  }

  moduleList(call: GrpcRequest<null>, callback: GrpcCallback<ModuleListResponse>) {
    const modules = this._serviceRegistry.getModuleDetailsList();
    callback(null, { modules });
  }

  /**
   * Ends the module-list streams normally (shutdown, after tryShutdown started): they
   * never end by themselves and would hold tryShutdown until it is forced. Idempotent.
   */
  endStreams() {
    this.watchers.endAll();
  }

  watchModules(call: ServerWritableStream<void, ModuleListResponse>) {
    // false: shutdown already ended the streams, the call is ended and must not be written
    if (!this.watchers.add(call)) return;
    const listener = () => {
      if (!this.watchers.isOpen(call)) {
        this.moduleRegister.removeListener('serving-modules-update', listener);
        return;
      }
      try {
        const modules = this._serviceRegistry.getModuleDetailsList();
        call.write({ modules });
      } catch {
        this.moduleRegister.removeListener('serving-modules-update', listener);
      }
    };
    this.moduleRegister.on('serving-modules-update', listener);
    const detach = () => {
      this.watchers.remove(call);
      this.moduleRegister.removeListener('serving-modules-update', listener);
    };
    call.on('cancelled', detach);
    call.on('close', detach);
    call.on('error', detach);
  }

  async _registerModule(
    moduleName: string,
    moduleUrl: string,
    healthStatus?: HealthCheckStatus,
  ) {
    if (healthStatus === undefined) {
      throw new Error('No module health status provided');
    }
    ConduitGrpcSdk.Logger.log(
      `SD: registering: ${moduleName} ${moduleUrl} ${healthStatus}`,
    );
    this._serviceMonitor.reportModule('register', moduleName, moduleUrl, healthStatus);
  }

  async registerModule(
    call: any,
    callback: GrpcResponse<{ result: boolean; coreInstanceId: string }>,
  ) {
    if (!callerOwnsModule(call, call.request.moduleName)) {
      callback(grpcCallbackError(errors.MODULE_NAME_MISMATCH));
      return;
    }
    if (!isValidHealthStatus(call.request.healthStatus)) {
      callback(grpcCallbackError(errors.INVALID_MODULE_HEALTH_STATUS));
      return;
    }
    await this._registerModule(
      call.request.moduleName,
      call.request.url,
      call.request.healthStatus as HealthCheckStatus,
    );
    this.updateState(call.request.moduleName, call.request.url);
    this.publishModuleData(
      'serving-modules-update',
      call.request.moduleName,
      call.request.url,
      call.request.healthStatus,
    );
    callback(null, { result: true, coreInstanceId: CORE_INSTANCE_ID });
  }

  moduleExists(
    call: GrpcRequest<{ moduleName: string }>,
    callback: GrpcResponse<{ url: string }>,
  ) {
    const module = this._serviceRegistry.getModule(call.request.moduleName);
    if (module) {
      callback(null, { url: module.address });
    } else {
      callback(grpcCallbackError(errors.MODULE_NOT_FOUND));
    }
  }

  private publishModuleData(
    type: string,
    name: string,
    url?: string,
    status?: HealthCheckStatus,
  ) {
    this.grpcSdk.bus!.publish(
      'config',
      JSON.stringify({
        type,
        name,
        url,
        status,
      }),
    );
  }

  private updateState(name: string, url: string) {
    this.grpcSdk
      .state!.modifyState(async (existingState: Indexable) =>
        upsertModuleInState(existingState, { name, url }),
      )
      .then(() => {
        ConduitGrpcSdk.Logger.log(`SD: Updated state for ${name} ${url}`);
      })
      .catch(error => {
        ConduitGrpcSdk.Logger.error(`SD: Failed to update state ${name} ${url}`);
        ConduitGrpcSdk.Logger.error(error as Error);
      });
  }
}

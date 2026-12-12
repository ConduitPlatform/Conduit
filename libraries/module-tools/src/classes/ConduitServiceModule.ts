import path from 'path';
import { EventEmitter } from 'events';
import { camelCase } from 'lodash-es';
import { status } from '@grpc/grpc-js';
import { ServerWritableStream } from '@grpc/grpc-js';
import { GrpcServer } from './GrpcServer.js';
import {
  ConduitGrpcSdk,
  GrpcCallback,
  GrpcRequest,
  GrpcResponse,
  HealthCheckRequest,
  HealthCheckResponse,
  HealthCheckResponse_ServingStatus,
  HealthCheckStatus,
  SetConfigRequest,
  SetConfigResponse,
  GetExportableResourcesRequest,
  GetExportableResourcesResponse,
  ExportResourcesRequest,
  ExportResourcesResponse,
  ImportResourcesRequest,
  ImportResourcesResponse,
} from '@conduitplatform/grpc-sdk';
import { RoutingManager } from '../routing/index.js';
import { callRejectionMessage, resolveHealthStatus } from '../utilities/moduleHealth.js';
import type {
  ExportableResource,
  ExportResult,
  ImportResult,
} from '../interfaces/ResourceExporter.js';

const HEALTH_CHANGED_EVENT = 'health-changed';

export abstract class ConduitServiceModule {
  protected readonly _moduleName: string;
  protected _serviceName?: string;
  protected _address!: string; // external address:port of service (LoadBalancer)
  protected grpcServer!: GrpcServer;
  protected readonly events: EventEmitter = new EventEmitter();
  private _serviceHealthState: HealthCheckStatus = HealthCheckStatus.SERVING; // default for health-agnostic modules

  protected constructor(moduleName: string) {
    this._moduleName = camelCase(moduleName);
  }

  private _registered = false;
  private _shuttingDown = false;

  get registered(): boolean {
    return this._registered;
  }

  set registered(registered: boolean) {
    const changed = this._registered !== registered;
    this._registered = registered;
    if (changed) this.events.emit(HEALTH_CHANGED_EVENT);
  }

  get shuttingDown(): boolean {
    return this._shuttingDown;
  }

  private get lifecycleFlags() {
    return { registered: this._registered, shuttingDown: this._shuttingDown };
  }

  protected _port!: string; // port to bring up gRPC service

  get port(): string {
    return this._port;
  }

  private _grpcSdk: ConduitGrpcSdk | undefined;

  public get grpcSdk(): ConduitGrpcSdk {
    if (!this._grpcSdk) throw new Error('grpcSdk not defined yet');
    return this._grpcSdk;
  }

  public set grpcSdk(grpcSdk: ConduitGrpcSdk) {
    if (this._grpcSdk) throw new Error('grpcSdk already defined');
    this._grpcSdk = grpcSdk;
  }

  get healthState() {
    return this._serviceHealthState;
  }

  /** What core is told: NOT_SERVING once shutdown began, whatever the module's own state is. */
  get reportedHealthState(): HealthCheckStatus {
    return this._shuttingDown ? HealthCheckStatus.NOT_SERVING : this._serviceHealthState;
  }

  /**
   * Own (non-health) RPCs must be answered with UNAVAILABLE while this returns a reason:
   * before registration and once shutdown began. Not tied to `active`, see isModuleReady.
   */
  protected callRejection(): string | undefined {
    return callRejectionMessage(this._moduleName, this.lifecycleFlags);
  }

  /** Readiness and `""` report NOT_SERVING from now on and own RPCs answer UNAVAILABLE. */
  beginShutdown() {
    if (this._shuttingDown) return;
    this._shuttingDown = true;
    ConduitGrpcSdk.Metrics?.set('module_health_state', 0);
    this.events.emit(HEALTH_CHANGED_EVENT);
  }

  /** Pushes the current health to core, as done on every health change. */
  protected reportHealthToCore() {
    if (!this._registered) return;
    try {
      this._grpcSdk?.config.moduleHealthProbe(this._moduleName, this._address);
    } catch (e) {
      ConduitGrpcSdk.Logger.warn(
        `Failed to report health to core: ${(e as Error).message}`,
      );
    }
  }

  updateHealth(state: HealthCheckStatus, init = false) {
    if (
      (state === HealthCheckStatus.UNKNOWN && !init) ||
      state === HealthCheckStatus.SERVICE_UNKNOWN
    ) {
      throw new Error(
        `Cannot explicitly set gRPC health state to ${HealthCheckStatus[state]}`,
      );
    }
    if (!init) {
      ConduitGrpcSdk.Metrics?.set(
        'module_health_state',
        state === HealthCheckStatus.SERVING && !this._shuttingDown ? 1 : 0,
      );
    }
    if (init) {
      this._serviceHealthState = state;
      return;
    }
    if (this._serviceHealthState !== state) {
      this._serviceHealthState = state;
      this.events.emit(HEALTH_CHANGED_EVENT);
      // do not push health updates until registered
      this.reportHealthToCore();
    }
  }

  private resolveHealth(service: string): HealthCheckResponse_ServingStatus {
    return resolveHealthStatus({
      service,
      ownServiceName: this._serviceName,
      functionalState: this._serviceHealthState,
      flags: this.lifecycleFlags,
    }) as unknown as HealthCheckResponse_ServingStatus;
  }

  healthCheck(
    call: GrpcRequest<HealthCheckRequest>,
    callback: GrpcCallback<HealthCheckResponse>,
  ) {
    callback(null, { status: this.resolveHealth(call.request.service ?? '') });
  }

  healthWatch(call: ServerWritableStream<HealthCheckRequest, HealthCheckResponse>) {
    const service = call.request.service ?? '';
    let last: HealthCheckResponse_ServingStatus | undefined;
    const stop = () => this.events.removeListener(HEALTH_CHANGED_EVENT, push);
    const push = () => {
      const next = this.resolveHealth(service);
      if (next === last) return;
      last = next;
      try {
        call.write({ status: next });
      } catch {
        // stream is gone
        stop();
      }
    };
    // one listener per Watch call, removed as soon as the call ends
    call.on('cancelled', stop);
    call.on('close', stop);
    call.on('error', stop);
    if (call.cancelled) return;
    this.events.on(HEALTH_CHANGED_EVENT, push);
    push();
  }

  abstract setConfig(
    call: GrpcRequest<SetConfigRequest>,
    callback: GrpcResponse<SetConfigResponse>,
  ): Promise<void>;

  /** Override to declare which resource types this module can export/import. Default: none. */
  protected getExportableResources(): ExportableResource[] {
    return [];
  }

  /** Override to export resources. resourceTypes empty = export all. Default: empty. */
  protected async exportResources(_resourceTypes: string[]): Promise<ExportResult> {
    return {};
  }

  /** Override to import resources. Default: no-op. */
  protected async importResources(_resources: ExportResult): Promise<ImportResult> {
    return {};
  }

  protected getExportableResourcesHandler(
    _call: GrpcRequest<GetExportableResourcesRequest>,
    callback: GrpcResponse<GetExportableResourcesResponse>,
  ): void {
    try {
      const resources = this.getExportableResources();
      callback(null, { resources: JSON.stringify(resources) });
    } catch (e) {
      callback({ code: status.INTERNAL, message: (e as Error).message });
    }
  }

  protected async exportResourcesHandler(
    call: GrpcRequest<ExportResourcesRequest>,
    callback: GrpcResponse<ExportResourcesResponse>,
  ): Promise<void> {
    try {
      const resourceTypes = call.request.resourceTypes ?? [];
      const data = await this.exportResources(resourceTypes);
      callback(null, { data: JSON.stringify(data) });
    } catch (e) {
      callback({ code: status.INTERNAL, message: (e as Error).message });
    }
  }

  protected async importResourcesHandler(
    call: GrpcRequest<ImportResourcesRequest>,
    callback: GrpcResponse<ImportResourcesResponse>,
  ): Promise<void> {
    try {
      const data = JSON.parse(call.request.data) as ExportResult;
      const result = await this.importResources(data);
      callback(null, { result: JSON.stringify(result) });
    } catch (e) {
      const err = e as Error;
      if (err instanceof SyntaxError) {
        callback({
          code: status.INVALID_ARGUMENT,
          message: 'Invalid JSON in import data',
        });
      } else {
        callback({ code: status.INTERNAL, message: err.message });
      }
    }
  }

  protected async addHealthCheckService() {
    await this.grpcServer.addService(
      path.resolve(__dirname, './grpc_health_check.proto'),
      'grpc.health.v1.Health',
      {
        Check: this.healthCheck.bind(this),
        Watch: this.healthWatch.bind(this),
      },
      true,
      false, // must answer while starting and shutting down
    );
  }

  protected async addModuleService() {
    await this.grpcServer.addService(
      path.resolve(__dirname, './module.proto'),
      'conduit.module.v1.ConduitModule',
      {
        SetConfig: this.setConfig.bind(this),
        GetExportableResources: this.getExportableResourcesHandler.bind(this),
        ExportResources: this.exportResourcesHandler.bind(this),
        ImportResources: this.importResourcesHandler.bind(this),
      },
    );
    await this.grpcServer.addService(
      path.resolve(__dirname, './module.proto'),
      'conduit.module.v1.ClientRouter',
      {
        Route: RoutingManager.ClientController.handleRequest.bind(
          RoutingManager.ClientController,
        ),
        SocketRoute: RoutingManager.ClientController.handleRequest.bind(
          RoutingManager.ClientController,
        ),
      },
    );
    await this.grpcServer.addService(
      path.resolve(__dirname, './module.proto'),
      'conduit.module.v1.AdminRouter',
      {
        Route: RoutingManager.AdminController.handleRequest.bind(
          RoutingManager.AdminController,
        ),
        SocketRoute: RoutingManager.AdminController.handleRequest.bind(
          RoutingManager.AdminController,
        ),
      },
    );
  }
}

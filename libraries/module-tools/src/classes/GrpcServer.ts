import { addServiceToServer, createServer, wrapGrpcFunctions } from '../helpers/index.js';
import { Server } from '@grpc/grpc-js';
import { isNil } from 'lodash-es';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';

export class GrpcServer {
  private grpcServer?: Server;
  private started: boolean = false;
  private startedOnce: boolean = false;
  private _serviceNames: string[] = [];
  private scheduledRestart: any;
  private _postponeRequests = 0;
  private _useForce?: boolean;
  private closed = false;
  private callGate?: () => string | undefined;
  private _services: {
    protoPath: string;
    protoDescription: string;
    functions: { [name: string]: Function };
  }[] = [];

  constructor(
    port?: string,
    private readonly defaultMaxConnectionAgeMs?: number,
  ) {
    this._url = `0.0.0.0:${port ?? '5000'}`;
  }

  public async waitForReady() {
    while (!isNil(this.scheduledRestart)) {
      await this.wait(200);
    }
  }

  private _url: string;

  get url(): string {
    return this._url;
  }

  async createNewServer(useForce: boolean = false): Promise<number> {
    if (isNil(this._useForce)) {
      this._useForce = useForce;
    }
    const serverResult = await createServer(this._url, this.defaultMaxConnectionAgeMs);
    this.grpcServer = serverResult.server;
    this._url = this._url.split(':')[0] + ':' + serverResult.port.toString();
    return serverResult.port;
  }

  async addService(
    protoPath: string,
    protoDescription: string,
    functions: { [name: string]: Function },
    noAuth: boolean = false,
    gated: boolean = true,
  ): Promise<GrpcServer> {
    functions = wrapGrpcFunctions(
      functions,
      this.postponeRestart.bind(this),
      noAuth,
      // resolved per call, so the gate can be set after services were added
      gated ? () => this.callGate?.() : undefined,
    );
    if (this._serviceNames.indexOf(protoDescription) !== -1) {
      ConduitGrpcSdk.Logger.log('Service already exists, performing replace');
      this._services[this._serviceNames.indexOf(protoDescription)] = {
        protoPath,
        protoDescription,
        functions,
      };
      this.scheduleRefresh();
      return this;
    } else {
      this._services.push({ protoPath, protoDescription, functions });
      this._serviceNames.push(protoDescription);
      if (this.started) {
        ConduitGrpcSdk.Logger.log('Server already started, scheduling refresh..');
        this.scheduleRefresh();
        return this;
      } else {
        if (!this.grpcServer) {
          await this.wait(1000);
        }
        addServiceToServer(this.grpcServer!, protoPath, protoDescription, functions);
        return this;
      }
    }
  }

  /** Calls to services added with `gated` are refused with UNAVAILABLE while this returns a reason. */
  setCallGate(gate: () => string | undefined) {
    this.callGate = gate;
  }

  /** Stops accepting connections and waits for in-flight calls. Never recreates the server afterwards. */
  tryShutdown(): Promise<void> {
    this.stopForShutdown();
    const server = this.grpcServer;
    if (!server) return Promise.resolve();
    return new Promise<void>((resolve, reject) =>
      server.tryShutdown(err => (err ? reject(err) : resolve())),
    );
  }

  forceShutdown() {
    this.stopForShutdown();
    this.grpcServer?.forceShutdown();
  }

  private stopForShutdown() {
    this.closed = true;
    this.started = false;
    if (this.scheduledRestart) {
      clearTimeout(this.scheduledRestart);
      this.scheduledRestart = undefined;
    }
  }

  async wait(time: number) {
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        clearTimeout(timeout);
        resolve();
      }, time);
    });
  }

  async refresh(): Promise<void> {
    if (this.closed) return;
    if (this.started) {
      this.started = false;
      if (this._useForce) {
        this.grpcServer!.forceShutdown();
      } else {
        //gracefully shutdown so that there are no service disruption
        await new Promise<void>(resolve => this.grpcServer!.tryShutdown(() => resolve()));
      }
    }
    await this.createNewServer();
    this._services.forEach(service => {
      addServiceToServer(
        this.grpcServer!,
        service.protoPath,
        service.protoDescription,
        service.functions,
      );
    });
    if (!this.started && this.startedOnce) {
      this.grpcServer!.start();
      this.started = true;
    }
  }

  scheduleRefresh() {
    if (this.closed) return;
    if (this.scheduledRestart) {
      clearTimeout(this.scheduledRestart);
    }
    const self = this;
    this.scheduledRestart = setTimeout(async () => {
      ConduitGrpcSdk.Logger.log('Begin refresh');
      try {
        await self.refresh();
      } catch (err) {
        // e.g. the port could not be bound again: logged, not an unhandled rejection
        ConduitGrpcSdk.Logger.error(err as Error);
      }
      ConduitGrpcSdk.Logger.log('Refresh complete');
      clearTimeout(self.scheduledRestart);
      self.scheduledRestart = undefined;
      self._postponeRequests = 0;
    }, 2000);
  }

  start(): void {
    if (this.started) {
      ConduitGrpcSdk.Logger.error('gRPC server is already running!');
      return;
    } else if (!this.started && this.startedOnce) {
      ConduitGrpcSdk.Logger.error('gRPC server is down for refresh!');
    }
    this.started = true;
    this.startedOnce = true;
    this.grpcServer?.start();
  }

  private postponeRestart() {
    if (!this.scheduledRestart || this._postponeRequests > 5) return;
    this._postponeRequests++;
    this.scheduleRefresh();
  }
}

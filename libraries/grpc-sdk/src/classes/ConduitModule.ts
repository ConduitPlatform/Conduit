import {
  getGrpcSignedTokenInterceptor,
  getModuleNameInterceptor,
} from '../interceptors/index.js';
import {
  Channel,
  Client,
  CompatServiceDefinition,
  createChannel,
  createClientFactory,
} from 'nice-grpc';
import { retryMiddleware } from 'nice-grpc-client-middleware-retry';
import {
  ConduitModuleDefinition,
  HealthCheckResponse,
  HealthDefinition,
} from '../protoUtils/index.js';
import { EventEmitter } from 'events';
import { getInterceptors } from '../utilities/GrpcSdkContext.js';

export class ConduitModule<T extends CompatServiceDefinition> {
  protected channel?: Channel;
  protected protoPath?: string;
  protected type?: T;
  protected readonly healthCheckEmitter = new EventEmitter();

  constructor(
    readonly _clientName: string,
    private readonly _serviceName: string,
    private _serviceUrl: string,
    private readonly _grpcToken?: string,
  ) {}

  private _client?: Client<T>;

  get client(): Client<T> | undefined {
    return this._client;
  }

  private _healthClient?: Client<typeof HealthDefinition>;

  get healthClient(): Client<typeof HealthDefinition> | undefined {
    return this._healthClient;
  }

  private _moduleClient?: Client<typeof ConduitModuleDefinition>;

  get moduleClient(): Client<typeof ConduitModuleDefinition> | undefined {
    return this._moduleClient;
  }

  get active(): boolean {
    if (!this.channel) {
      return false;
    }
    const connectivityState = this.channel.getConnectivityState(true);
    return connectivityState === 2 || connectivityState === 1 || connectivityState === 0;
  }

  /** True when the underlying channel has been closed (or never opened). */
  get closed(): boolean {
    return !this.channel;
  }

  /** The address the channel is (or will be, once reopened) connected to. */
  get serviceUrl(): string {
    return this._serviceUrl;
  }

  get healthCheckWatcher() {
    return this.healthCheckEmitter;
  }

  initializeClient(type: T): Client<T> {
    if (this._client) return this._client;
    this.type = type;
    this.openConnection();
    return this._client!;
  }

  /**
   * @param serviceUrl when a new channel has to be created, connect to this
   * address instead of the previously known one. Ignored for a live channel.
   */
  openConnection(serviceUrl?: string) {
    if (this.channel) {
      // used to make sure a connection attempt is made
      this.channel.getConnectivityState(true);
      return;
    }
    if (serviceUrl) this._serviceUrl = serviceUrl;
    // ConduitGrpcSdk.Logger.log(`Opening connection for ${this._serviceName}`);
    const channel = createChannel(this._serviceUrl, undefined, {
      'grpc.max_receive_message_length': 1024 * 1024 * 100,
      'grpc.max_send_message_length': 1024 * 1024 * 100,
      // round-robin by default to support multiple resolved IPs
      'grpc.service_config': JSON.stringify({
        loadBalancingConfig: [{ round_robin: {} }],
      }),
      // minimum interval between DNS re-resolutions. grpc-js only re-resolves when a
      // connection drops, so new replicas are found after a drop (servers cap the
      // connection age for that), not on a timer
      'grpc.dns_min_time_between_resolutions_ms': 5000,
      // keepalive pings to detect dead connections (10s idle)
      'grpc.keepalive_time_ms': 10000,
      // reach a restarted module soon (the default backoff grows to 2 minutes)
      'grpc.max_reconnect_backoff_ms': 5000,
    });
    let clientFactory = createClientFactory()
      .use(
        this._grpcToken
          ? getGrpcSignedTokenInterceptor(this._grpcToken)
          : getModuleNameInterceptor(this._clientName),
      )
      .use(retryMiddleware);
    for (const interceptor of getInterceptors()) {
      clientFactory = clientFactory.use(interceptor);
    }
    this.channel = channel;
    this._client = clientFactory.create(this.type!, channel, {
      '*': {
        // https://grpc.github.io/grpc/core/md_doc_statuscodes.html
        retryableStatuses: [1, 10, 14], // handle: cancelled, aborted, unavailable
        retryBaseDelayMs: 250,
        retryMaxAttempts: 5,
        retry: true,
      },
    });
    this._healthClient = clientFactory.create(HealthDefinition, channel);
    this._moduleClient = clientFactory.create(ConduitModuleDefinition, channel);
    const monitorChannel = () => {
      // bound to its own channel: a stale loop must not outlive a closed channel
      // (or hop onto the channel of a later openConnection())
      if (this.channel !== channel) return;
      try {
        const state = channel.getConnectivityState(true);
        channel.watchConnectivityState(state, Infinity, monitorChannel);
      } catch (e) {}
    };
    monitorChannel();
  }

  /**
   * Reconnects to `serviceUrl` when the channel was closed or the module is registered
   * at a different address than the one this client targets. A live channel at the
   * right address is left alone.
   * @param allowed false leaves the client untouched, e.g. for a module that is not
   * serving, so that a client closed for that reason stays closed.
   * @returns whether the client was reconnected
   */
  reconnectIfStale(serviceUrl: string, allowed: boolean = true): boolean {
    if (!allowed || (!this.closed && this._serviceUrl === serviceUrl)) return false;
    this.closeConnection();
    this.openConnection(serviceUrl);
    return true;
  }

  closeConnection() {
    if (!this.channel) return;
    // ConduitGrpcSdk.Logger.warn(`Closing connection for ${this._serviceName}`);
    // close() fires the connectivity watcher synchronously: with the field still set,
    // monitorChannel would see its channel as current and revive it
    const channel = this.channel;
    this.channel = undefined;
    channel.close();
  }

  check(service: string = '') {
    return this.healthClient!.check({ service }).then((res: HealthCheckResponse) => {
      return res.status;
    });
  }

  async watch(service: string = '') {
    const self = this;
    const serviceName = this.type?.name;
    this.healthCheckEmitter.setMaxListeners(150);
    try {
      const call = this.healthClient!.watch({ service });
      for await (const data of call) {
        self.healthCheckEmitter.emit(`grpc-health-change:${serviceName}`, data.status);
      }
    } catch (error) {
      // uncomment for debug when needed
      // currently is misleading if left on
      // ConduitGrpcSdk.Logger.warn('Connection to gRPC server closed');
    }
  }
}

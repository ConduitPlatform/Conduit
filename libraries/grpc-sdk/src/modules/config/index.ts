import { EventEmitter } from 'events';
import { ConduitModule } from '../../classes/index.js';
import { HealthCheckStatus } from '../../types/index.js';
import {
  ConfigDefinition,
  ModuleHealthRequest,
  RegisterModuleRequest,
} from '../../protoUtils/index.js';
import { Indexable } from '../../interfaces/index.js';
import { getLogger } from '../../utilities/GrpcSdkContext.js';
import { ClusterOptions, RedisOptions } from 'ioredis';
import { status } from '@grpc/grpc-js';
import { sleep } from '../../utilities/sleep.js';
import { Backoff, LogThrottle } from '../../utilities/backoff.js';
import { SingleFlight, StreamRestartPolicy } from '../../utilities/singleFlight.js';

/** What `registerModule` sent, kept to repeat it when core lost it. */
type Registration = { name: string; url: string; healthStatus: number };

export class Config extends ConduitModule<typeof ConfigDefinition> {
  private readonly emitter = new EventEmitter();
  private coreLive = false;
  private readonly _serviceHealthStatusGetter?: () => HealthCheckStatus;
  // at most one module-list stream, whoever asks for it (reconnect path, health probe)
  private readonly streamFlight = new SingleFlight();
  private readonly streamRestart = new StreamRestartPolicy();
  private registration?: Registration;
  // a newer re-registration (or a broken stream) supersedes the retries of an older one
  private reRegistrationEpoch = 0;
  private readonly reRegisterWarn = new LogThrottle(10_000);
  private newRegistrationBackoff = () => new Backoff(250, 5000);

  constructor(
    moduleName: string,
    readonly url: string,
    serviceHealthStatusGetter?: () => HealthCheckStatus,
    grpcToken?: string,
  ) {
    super(moduleName, 'config', url, grpcToken);
    this.initializeClient(ConfigDefinition);
    this._serviceHealthStatusGetter = serviceHealthStatusGetter;
    this.emitter.setMaxListeners(150);
  }

  getServerConfig() {
    const request = {};
    return this.client!.getServerConfig(request).then(res => {
      return JSON.parse(res.data);
    });
  }

  getModuleUrlByName(name: string): Promise<{ url: string }> {
    if (name === 'core') return Promise.resolve({ url: this.url });
    return this.client!.getModuleUrlByName({ name: name }).then(res => {
      return { url: res.moduleUrl };
    });
  }

  get(name: string) {
    const request = {
      key: name,
    };
    return this.client!.get(request).then(res => {
      return JSON.parse(res.data);
    });
  }

  delete(name: string) {
    return this.client!.deleteConfig({ key: name });
  }

  configure(config: any, schema: any, override: boolean) {
    const request = {
      config: JSON.stringify(config),
      schema: JSON.stringify(schema),
      override,
    };
    return this.client!.configure(request).then(res => {
      return JSON.parse(res.result);
    });
  }

  moduleExists(name: string) {
    const request = {
      moduleName: name,
    };
    return this.client!.moduleExists(request);
  }

  moduleList(): Promise<any[]> {
    const request = {};
    return this.client!.moduleList(request)
      .then(res => res.modules)
      .catch(err => {
        if (this._clientName === 'core') return [];
        throw err;
      });
  }

  async getRedisDetails(): Promise<{
    standalone?: RedisOptions;
    cluster?: ClusterOptions;
    redisHost?: string;
    redisPort?: number;
    redisUsername?: string;
    redisPassword?: string;
    redisConfig?: string;
  }> {
    const request: Indexable = {};
    const r = await this.client!.getRedisDetails(request);
    return {
      ...(r.standalone ? { standalone: JSON.parse(r.standalone) } : undefined),
      ...(r.cluster ? { cluster: JSON.parse(r.cluster) } : undefined),
      // maintain backwards compatibility with <=grpc-sdk-v0.16.0-alpha.20
      redisHost: r.redisHost,
      redisPort: r.redisPort,
      redisUsername: r.redisUsername,
      redisPassword: r.redisPassword,
      redisConfig: r.redisConfig,
    };
  }

  registerModule(
    name: string,
    url: string,
    healthStatus: Omit<HealthCheckStatus, HealthCheckStatus.SERVICE_UNKNOWN>,
  ) {
    const request: RegisterModuleRequest = {
      moduleName: name.toString(),
      url: url.toString(),
      healthStatus: healthStatus as number,
    };
    this.registration = {
      name: request.moduleName,
      url: request.url,
      healthStatus: request.healthStatus,
    };
    const self = this;
    return this.client!.registerModule(request).then(res => {
      self.coreLive = true;
      return res.result;
    });
  }

  /**
   * Repeats the registration, if the module made one, because core may have lost it
   * (restart, Redis data loss). Registration is idempotent on core's side. Failures
   * are retried with backoff in the background until one succeeds, a newer call
   * supersedes this one or the stream to core breaks (which comes back here).
   * Never rejects.
   * @returns whether the first attempt succeeded (true when there was nothing to send)
   */
  async reRegister(): Promise<boolean> {
    const registration = this.registration;
    if (!registration) return true;
    const epoch = ++this.reRegistrationEpoch;
    if (await this.sendRegistration(registration)) return true;
    this.retryRegistration(registration, epoch).catch(() => {});
    return false;
  }

  private async sendRegistration(registration: Registration): Promise<boolean> {
    try {
      // the current health, not the one at first registration: core must not be
      // told a module that is serving now is still starting
      let healthStatus = this._serviceHealthStatusGetter
        ? (this._serviceHealthStatusGetter() as number)
        : registration.healthStatus;
      // SERVICE_UNKNOWN is not a valid registration status
      if (healthStatus === HealthCheckStatus.SERVICE_UNKNOWN) {
        healthStatus = HealthCheckStatus.UNKNOWN;
      }
      await this.client!.registerModule({
        moduleName: registration.name,
        url: registration.url,
        healthStatus,
      });
      this.coreLive = true;
      return true;
    } catch (err) {
      if (this.reRegisterWarn.shouldLog()) {
        getLogger().warn(
          `Re-registration with core failed, retrying: ${(err as Error)?.message}`,
        );
      }
      return false;
    }
  }

  private async retryRegistration(registration: Registration, epoch: number) {
    const backoff = this.newRegistrationBackoff();
    while (epoch === this.reRegistrationEpoch) {
      await sleep(backoff.next());
      if (epoch !== this.reRegistrationEpoch) return;
      if (await this.sendRegistration(registration)) return;
    }
  }

  moduleHealthProbe(name: string, url: string) {
    const request: ModuleHealthRequest = {
      moduleName: name.toString(),
      url,
      status: this._serviceHealthStatusGetter
        ? this._serviceHealthStatusGetter()
        : HealthCheckStatus.SERVICE_UNKNOWN,
    };
    const self = this;
    this.client!.moduleHealthProbe(request)
      .then(res => {
        if (!res && self.coreLive) {
          getLogger().warn('Core unhealthy');
          self.coreLive = false;
        } else if (res && !self.coreLive) {
          getLogger().log('Core is live');
          self.coreLive = true;
          // the connection came back: core may have lost us, and the stream may be gone
          self.reRegister().then(() => self.watchModules());
        }
      })
      .catch(err => {
        if ((err as { code?: number })?.code === status.NOT_FOUND) {
          // core answered, but does not know this module
          self.coreLive = true;
          self.reRegister();
        } else if (self.coreLive) {
          getLogger().warn('Core unhealthy');
          self.coreLive = false;
        }
      });
  }

  getModuleWatcher() {
    return this.emitter;
  }

  /**
   * Keeps one module-list stream open. When it ends, by error or normally (servers
   * close connections periodically), `core-status-update` is emitted after a backoff
   * and the owner reconnects to core and calls this again. A call while a stream is
   * running or being restarted does nothing. Never rejects.
   */
  async watchModules(): Promise<void> {
    if (!this.streamFlight.acquire()) return;
    const openedAt = Date.now();
    try {
      this.coreLive = true;
      this.emitModules(await this.moduleList());
      const call = this.client!.watchModules({});
      for await (const data of call) {
        this.emitModules(data.modules);
      }
    } catch (error) {
      getLogger().warn(`Module stream to core failed: ${(error as Error)?.message}`);
    }
    this.coreLive = false;
    // retries of an older registration belong to the connection that just ended
    this.reRegistrationEpoch++;
    getLogger().warn('Core unhealthy');
    // still holding the flight: nobody else may open a stream while we wait
    await sleep(this.streamRestart.delayAfterEnd(Date.now() - openedAt));
    this.streamFlight.release();
    this.emitter.emit('core-status-update', HealthCheckStatus.UNKNOWN);
  }

  // a faulty listener must not take the stream down
  private emitModules(modules: unknown) {
    try {
      this.emitter.emit('serving-modules-update', modules);
    } catch (err) {
      getLogger().error(err as Error);
    }
  }
}

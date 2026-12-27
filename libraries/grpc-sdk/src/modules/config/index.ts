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
import { CoreInstanceTokens } from '../../utilities/coreInstanceTokens.js';

const PERMANENT_REGISTRATION_CODES = new Set<number>([
  status.INVALID_ARGUMENT,
  status.PERMISSION_DENIED,
  status.UNAUTHENTICATED,
]);

/** Retrying cannot fix these: bad GRPC_KEY, missing credentials, invalid request. */
export function isPermanentRegistrationError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'number' && PERMANENT_REGISTRATION_CODES.has(code);
}

// what the client's retry middleware retries: a failure with another code is not transient
const TRANSIENT_CODES = new Set<number>([
  status.CANCELLED,
  status.ABORTED,
  status.UNAVAILABLE,
]);

/**
 * Second argument of `core-status-update`. With `quiet`, the stream ended in an
 * expected way (a recycle by the server, or a failure that is already being reported):
 * the reconnect should not log, unless it does not succeed promptly, in which case it
 * calls `onSlow` to log what was held back.
 */
export type CoreStatusDetail = { quiet: boolean; onSlow: () => void };

// An older core (it sends no instance id) cannot tell a recycled connection from a
// restart. A re-registration this soon after an expected stream recycle is taken as the
// former: a restarting core needs longer, and recovers what it knew from Redis.
const QUIET_RECYCLE_WINDOW_MS = 10_000;

// How long core has to list another, not serving instance before this one takes over. A
// rolling update may start slowly, and the new instance should then stay the listed one.
const TAKE_OVER_AFTER_MS = 10_000;

/** Emitted on the module watcher each time core accepted a repeated registration. */
export const RE_REGISTERED_EVENT = 'module-re-registered';

export type ReRegisteredInfo = {
  /**
   * The answering core is one this process has not registered with before (a restart,
   * a rollout, another replica), or it sent no instance id (older cores): it may have
   * lost what the module announced, so the announcements have to be repeated. False
   * when it is a core already seen, which keeps what it was told.
   */
  replayNeeded: boolean;
  /**
   * This instance took the place of another one of the module: core and the router sent
   * the module's requests there, so its routes have to be repeated to both.
   */
  tookOver?: boolean;
};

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
  private readonly coreInstances = new CoreInstanceTokens();
  // a newer re-registration (or a broken stream) supersedes the retries of an older one
  private reRegistrationEpoch = 0;
  private readonly reRegisterWarn = new LogThrottle(10_000);
  private readonly listFailureWarn = new LogThrottle(60_000);
  private shuttingDown = false;
  // the last stream ended in an expected recycle and has not been replaced yet
  private recycled = false;
  // when the last stream ended in an expected recycle (see QUIET_RECYCLE_WINDOW_MS)
  private lastQuietRecycleAt = Number.NEGATIVE_INFINITY;
  // where core sends the requests of this module, as far as this instance was told
  private listedUrl?: string;
  private otherInstanceDownSince?: number;
  private hasServed = false;
  private replacedWhileStarting = false;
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
      // the startup registration: the module announces everything itself right after
      self.coreInstances.record(res.coreInstanceId);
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
    if (!registration || this.shuttingDown) return true;
    const epoch = ++this.reRegistrationEpoch;
    const result = await this.sendRegistration(registration);
    if (typeof result === 'object') {
      this.emitReRegistered(result);
      return true;
    }
    if (result === 'retry') this.retryRegistration(registration, epoch).catch(() => {});
    return false;
  }

  /**
   * Core lists one instance per module, the last one that registered. When that one stops
   * serving while this one serves, register again, or the module stays down until some
   * instance restarts. Core sends the list every few seconds.
   *
   * An instance that was replaced this way while it was still starting, as in a slow
   * rolling update, takes its place back once it serves: the older one will stop soon.
   */
  private takeOverIfDown(modules: unknown) {
    const own = this.registration;
    const listed =
      own && Array.isArray(modules)
        ? modules.find(module => module?.moduleName === own.name)
        : undefined;
    const serving = this._serviceHealthStatusGetter?.() === HealthCheckStatus.SERVING;
    if (own && listed) {
      if (listed.url === own.url) this.replacedWhileStarting = false;
      else if (this.listedUrl === own.url && !this.hasServed) {
        this.replacedWhileStarting = true;
      }
      this.listedUrl = listed.url;
    }
    if (serving) this.hasServed = true;
    if (!own || !listed || listed.url === own.url || !serving) {
      this.otherInstanceDownSince = undefined;
      return;
    }
    if (this.replacedWhileStarting) {
      this.replacedWhileStarting = false;
      getLogger().info(`Taking the place of ${own.name} back from ${listed.url}`);
      void this.reRegister();
      return;
    }
    if (listed.serving) {
      this.otherInstanceDownSince = undefined;
      return;
    }
    this.otherInstanceDownSince ??= Date.now();
    if (Date.now() - this.otherInstanceDownSince < TAKE_OVER_AFTER_MS) return;
    this.otherInstanceDownSince = undefined;
    getLogger().warn(
      `The instance of ${own.name} at ${listed.url} is not serving, taking over`,
    );
    void this.reRegister();
  }

  /**
   * Core accepted a repeated registration, so it may have lost what the module announced
   * before (config schema, routes). Listeners replay it; see `ConduitGrpcSdk.onReRegistered`.
   */
  private emitReRegistered(info: ReRegisteredInfo) {
    try {
      this.emitter.emit(RE_REGISTERED_EVENT, info);
    } catch (err) {
      // a faulty listener must not break the registration path
      getLogger().error(err as Error);
    }
  }

  /** @returns 'permanent' when core refused in a way that retrying cannot change */
  private async sendRegistration(
    registration: Registration,
  ): Promise<ReRegisteredInfo | 'retry' | 'permanent'> {
    const tookOver = this.listedUrl !== undefined && this.listedUrl !== registration.url;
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
      const res = await this.client!.registerModule({
        moduleName: registration.name,
        url: registration.url,
        healthStatus,
      });
      this.coreLive = true;
      const quietRecycle = Date.now() - this.lastQuietRecycleAt < QUIET_RECYCLE_WINDOW_MS;
      const replayNeeded = this.coreInstances.replayNeeded(
        res?.coreInstanceId,
        quietRecycle,
      );
      return tookOver ? { replayNeeded: true, tookOver } : { replayNeeded };
    } catch (err) {
      if (isPermanentRegistrationError(err)) {
        getLogger().error(
          `Re-registration with core was refused, not retrying: ${(err as Error)?.message}`,
        );
        return 'permanent';
      }
      if (this.reRegisterWarn.shouldLog()) {
        getLogger().warn(
          `Re-registration with core failed, retrying: ${(err as Error)?.message}`,
        );
      }
      return 'retry';
    }
  }

  private async retryRegistration(registration: Registration, epoch: number) {
    const backoff = this.newRegistrationBackoff();
    while (epoch === this.reRegistrationEpoch && !this.shuttingDown) {
      await sleep(backoff.next());
      if (epoch !== this.reRegistrationEpoch || this.shuttingDown) return;
      const result = await this.sendRegistration(registration);
      if (typeof result === 'object') this.emitReRegistered(result);
      if (result !== 'retry') return;
    }
  }

  /**
   * The module is going away: from now on it neither re-registers, probes core nor
   * restarts the module-list stream. Idempotent.
   */
  beginShutdown() {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    // pending registration retries stop at their next check
    this.reRegistrationEpoch++;
  }

  moduleHealthProbe(name: string, url: string) {
    if (this.shuttingDown) return;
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
        if (self.shuttingDown) return;
        if (!res && self.coreLive) {
          getLogger().warn('Core unhealthy');
          self.coreLive = false;
        } else if (res && !self.coreLive) {
          // after an expected stream recycle this is just the reconnect finishing
          if (self.recycled) getLogger().info('Core is live');
          else getLogger().log('Core is live');
          self.coreLive = true;
          // the connection came back: core may have lost us, and the stream may be gone
          self.reRegister().then(() => self.watchModules());
        }
      })
      .catch(err => {
        if (self.shuttingDown) return;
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
    if (this.shuttingDown || !this.streamFlight.acquire()) return;
    this.recycled = false;
    const openedAt = Date.now();
    let failure: Error | undefined;
    try {
      this.coreLive = true;
      this.emitModules(await this.moduleList());
      const call = this.client!.watchModules({});
      for await (const data of call) {
        this.emitModules(data.modules);
      }
    } catch (error) {
      failure = error as Error;
    }
    this.coreLive = false;
    // retries of an older registration belong to the connection that just ended
    this.reRegistrationEpoch++;
    if (this.shuttingDown) {
      this.streamFlight.release();
      return;
    }
    const lived = Date.now() - openedAt;
    const reason = failure ? failure.message : 'ended by the server';
    const code = (failure as { code?: unknown } | undefined)?.code;
    const logFailure = () => {
      if (failure) getLogger().warn(`Module stream to core failed: ${failure.message}`);
      getLogger().warn('Core unhealthy');
    };
    let detail: CoreStatusDetail;
    if (this.streamRestart.isStable(lived)) {
      // servers close connections periodically (max connection age): expected
      getLogger().info(`Stream to core recycled, reconnecting (${reason})`);
      this.recycled = true;
      this.lastQuietRecycleAt = Date.now();
      detail = {
        quiet: true,
        onSlow: () => {
          this.recycled = false;
          logFailure();
        },
      };
    } else if (
      typeof code === 'number' &&
      !TRANSIENT_CODES.has(code) &&
      !this.listFailureWarn.shouldLog()
    ) {
      // the same permanent failure on every attempt: reported once a minute
      detail = { quiet: true, onSlow: () => {} };
    } else {
      logFailure();
      detail = { quiet: false, onSlow: () => {} };
    }
    // still holding the flight: nobody else may open a stream while we wait
    await sleep(this.streamRestart.delayAfterEnd(lived));
    this.streamFlight.release();
    if (this.shuttingDown) return;
    this.emitter.emit('core-status-update', HealthCheckStatus.UNKNOWN, detail);
  }

  // a faulty listener must not take the stream down
  private emitModules(modules: unknown) {
    this.takeOverIfDown(modules);
    try {
      this.emitter.emit('serving-modules-update', modules);
    } catch (err) {
      getLogger().error(err as Error);
    }
  }
}

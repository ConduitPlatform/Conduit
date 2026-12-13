import {
  ConduitGrpcSdk,
  GrpcCallback,
  GrpcRequest,
  GrpcResponse,
  Indexable,
} from '@conduitplatform/grpc-sdk';
import {
  GetConfigResponse,
  GetRedisDetailsResponse,
  UpdateConfigRequest,
  UpdateConfigResponse,
} from './interfaces/index.js';
import { grpcCallbackError } from '@conduitplatform/module-tools';
import { errors } from './errors.js';
import * as models from './models/index.js';
import { ServiceDiscovery } from './service-discovery/index.js';
import { ConfigStorage } from './storage/index.js';
import parseConfigSchema from './utils/index.js';
import { IModuleConfig } from './interfaces/IModuleConfig.js';
import convict from 'convict';
import {
  mergeWithStoredConfig,
  needsConfigRouteRegistration,
} from './utils/configMerge.js';
import { RedisOptions } from 'ioredis';
import { ServiceRegistry } from './service-discovery/ServiceRegistry.js';
import { settleThenThrow } from './utils/settleThenThrow.js';
import type { GrpcHandler } from './utils/gatedHandlers.js';
import { upsertModuleSchemaInState } from './utils/moduleState.js';
import { createModelsInitializer } from './utils/createModelsInitializer.js';
import { retryBounded } from './utils/retryBounded.js';
import { normalizeConfigSchema, planConfigRouteSync } from './utils/configRouteSync.js';
import { createSingleFlight } from './utils/singleFlight.js';
import { withTimeout } from './utils/withTimeout.js';
import { parseConfigBusMessage } from './configBus.js';

const UPDATE_STATE_ATTEMPTS = 5;
const UPDATE_STATE_RETRY_MS = 1000;
const STATE_READ_TIMEOUT_MS = 5000;
const LEGACY_COMMUNICATIONS_CONFIG_KEYS = new Set(['email', 'pushNotifications', 'sms']);

export default class ConfigManager {
  grpcSdk: ConduitGrpcSdk;
  private readonly serviceDiscovery: ServiceDiscovery;
  private ready = false;
  private stopped = false;
  private _configStorage: ConfigStorage;
  private adminModule: any;
  // schemas of the modules that configured: lets core put them back into the Redis state
  // (which the config routes are recovered from) after Redis lost it
  private readonly configSchemas = new Map<string, convict.Config<unknown>>();
  private readonly schemaRepairs = new Set<string>();
  // modules whose config routes were registered with the admin module
  private readonly configRoutesRegistered = new Set<string>();
  // what those routes were built from, in the shape the shared state stores it
  private readonly registeredSchemas = new Map<string, unknown>();
  private readonly syncRoutesFromRedis = createSingleFlight(() =>
    this.readStateAndSyncConfigRoutes(),
  );
  private readonly modelsInitializer = createModelsInitializer({
    register: () => this.registerModels(),
    sync: () => this._configStorage.onDatabaseAvailable(),
    onFirstAttempt: () => this._configStorage.startDbSyncDeadline(),
  });

  constructor(
    grpcSdk: ConduitGrpcSdk,
    private readonly core: any,
  ) {
    this.grpcSdk = grpcSdk;
    this.serviceDiscovery = new ServiceDiscovery(grpcSdk);
    this._configStorage = new ConfigStorage(core, grpcSdk, this.serviceDiscovery);
    this._configStorage.onProvisionalReplaced = (name, config) =>
      this.adoptStoredConfig(name, config);
  }

  /**
   * The first database sync replaced a config this process had seeded from defaults
   * (core and admin configure before the database is registered; a random admin token
   * secret was generated then). Takes the same path as a config update from the bus:
   * locally right away, and published for the replicas that run on their own copy.
   */
  private adoptStoredConfig(name: string, config: unknown) {
    const json = JSON.stringify(config);
    if (name === 'admin') {
      this.adminModule?.handleConfigUpdate(config);
      this.grpcSdk.bus!.publish('admin:config:update', json);
    } else if (name === 'core') {
      // nothing in this process caches the core config: it is read from Redis
      this.grpcSdk.bus!.publish('core:config:update', json);
    }
  }

  setAdminModule(adminModule: any) {
    this.adminModule = adminModule;
    // other cores learn module admin routes from the bus; repair a lost message
    this.serviceDiscovery.onStateSynced(state => {
      // The read of the stored rows starts first. The routes are taken from the snapshot
      // right away; chains of the shared state are written only once the read has
      // succeeded, so that a core that could not read the rows (its copy may predate a
      // patch of another core) never writes chains from it.
      const refreshed = adminModule.refreshStoredMiddlewareCopy();
      adminModule.syncRoutesFromState(state);
      // config routes are registered by the core that handled `configure` only
      this.syncConfigRoutes(state);
      adminModule.repairRoutesInState(state, refreshed);
    });
  }

  private repairStateSchemas(state: Indexable) {
    const modules = Array.isArray(state?.modules)
      ? (state.modules as IModuleConfig[])
      : [];
    for (const entry of modules) {
      const schema = this.configSchemas.get(entry?.name);
      if (!schema || entry.configSchema || this.schemaRepairs.has(entry.name)) continue;
      this.schemaRepairs.add(entry.name);
      // onlyIfMissing: the snapshot may be stale by the time the state is locked
      this.updateState(entry.name, schema, true).finally(() =>
        this.schemaRepairs.delete(entry.name),
      );
    }
  }

  getModuleUrlByName(moduleName: string): string | undefined {
    return this.serviceDiscovery.getModuleUrlByName(moduleName);
  }

  getModuleUrlByNameGrpc(
    call: GrpcRequest<{ name: string }>,
    callback: GrpcResponse<{ moduleUrl: string }>,
  ) {
    const name = call.request.name;
    const result = this.getModuleUrlByName(name);
    if (!result) {
      return callback(grpcCallbackError(errors.MODULE_NOT_FOUND));
    }
    callback(null, { moduleUrl: result });
  }

  /**
   * Whether core has finished bootstrap and registry recovery. Until then the Config
   * RPCs answer UNAVAILABLE, which the SDK retries, instead of UNIMPLEMENTED (service
   * not added yet) or a partial module list.
   */
  isReady() {
    return this.ready;
  }

  markReady() {
    this.ready = true;
  }

  /**
   * Shutdown: stops everything that writes state in the background (service monitor,
   * state sync, recovery retries, db sync/reconcile timers). Modules stay registered and
   * Redis state stays as it is. Final.
   */
  stop() {
    this.stopped = true;
    this.serviceDiscovery.stop();
    this._configStorage.stop();
  }

  /** Shutdown: ends the module-list streams, see ServiceDiscovery.endStreams. */
  endStreams() {
    this.serviceDiscovery.endStreams();
  }

  /** Resolves when module recovery is done or its bound has passed. */
  recovered() {
    return this.serviceDiscovery.recovered;
  }

  /** The real Config RPC handlers; GrpcServer serves them through createGatedHandlers. */
  configHandlers(): Record<string, GrpcHandler> {
    return {
      get: this.getGrpc.bind(this),
      getServerConfig: this.getServerConfig.bind(this),
      getRedisDetails: this.getRedisDetails.bind(this),
      configure: this.configureModule.bind(this),
      moduleExists: this.serviceDiscovery.moduleExists.bind(this.serviceDiscovery),
      registerModule: this.serviceDiscovery.registerModule.bind(this.serviceDiscovery),
      moduleList: this.serviceDiscovery.moduleList.bind(this.serviceDiscovery),
      watchModules: this.serviceDiscovery.watchModules.bind(this.serviceDiscovery),
      moduleHealthProbe: this.serviceDiscovery.moduleHealthProbe.bind(
        this.serviceDiscovery,
      ),
      getModuleUrlByName: this.getModuleUrlByNameGrpc.bind(this.serviceDiscovery),
      deleteConfig: this.deleteConfigGrpc.bind(this),
    };
  }

  /** The Config service itself is added by GrpcServer, as soon as the port is bound. */
  async initialize() {
    this.serviceDiscovery.beginMonitors();
    this.serviceDiscovery.onStateSynced(state => this.repairStateSchemas(state));
    this._configStorage.beginConfigRepair();
    // a peer core that handled `configure` announces the schema it stored
    this.grpcSdk.bus!.subscribe(
      'config',
      (message: string) => {
        if (this.stopped) return;
        const parsed = parseConfigBusMessage(message);
        if (parsed.kind !== 'config-schema-updated') return;
        this.syncRoutesFromRedis().catch(e =>
          ConduitGrpcSdk.Logger.warn(
            `Config-manager: syncing config routes failed, the next state sync retries: ${
              e instanceof Error ? e.message : String(e)
            }`,
          ),
        );
      },
      'config-manager',
    );
  }

  /**
   * Registers the config routes of every module whose schema the shared state knows and
   * this core has not registered (or registered differently). Reads nothing, writes
   * nothing and logs nothing when the core is up to date.
   */
  private syncConfigRoutes(state: unknown) {
    if (!this.adminModule || this.stopped) return;
    for (const { name, schema } of planConfigRouteSync(state, this.registeredSchemas)) {
      try {
        this.registerConfigRoutes(name, schema as convict.Config<unknown>);
        ConduitGrpcSdk.Logger.info(`Config-manager: registered config routes of ${name}`);
      } catch (e) {
        // the next sync retries it
        ConduitGrpcSdk.Logger.error(
          `Config-manager: could not register config routes of ${name}: ${
            e instanceof Error ? e.message : String(e)
          }`,
        );
      }
    }
  }

  private async readStateAndSyncConfigRoutes() {
    if (this.stopped) return;
    const raw = await withTimeout(
      'reading state',
      async () => this.grpcSdk.state!.getState(),
      STATE_READ_TIMEOUT_MS,
    );
    if (!raw || this.stopped) return;
    this.syncConfigRoutes(JSON.parse(raw));
  }

  async recoverConfigRoutes() {
    const loadedState = await this.grpcSdk.state!.getState();
    try {
      if (!loadedState || loadedState.length === 0) return;
      const state = JSON.parse(loadedState);
      if (!state.modules) return Promise.resolve();
      for (const module of state.modules) {
        if (module.configSchema) {
          this.registerConfigRoutes(module.name, module.configSchema);
        }
      }
    } catch {
      ConduitGrpcSdk.Logger.error('Failed to recover state');
    }
  }

  getServerConfig(call: GrpcRequest<null>, callback: GrpcCallback<GetConfigResponse>) {
    this._configStorage
      .getConfig('core')
      .then(config => {
        callback(null, {
          data: JSON.stringify({
            url: (config! as unknown as { hostUrl: string }).hostUrl,
            env: (config! as unknown as { env: string })!.env,
          }),
        });
      })
      .catch(() => {
        return callback(grpcCallbackError(errors.SERVER_CONFIG_NOT_FOUND));
      });
  }

  getRedisDetails(
    call: GrpcRequest<null>,
    callback: GrpcCallback<GetRedisDetailsResponse>,
  ) {
    const redisDetails = this.grpcSdk.redisDetails;
    if (redisDetails.hasOwnProperty('nodes')) {
      callback(null, {
        cluster: JSON.stringify(redisDetails),
      });
    } else {
      callback(null, {
        standalone: JSON.stringify(redisDetails),
        // maintain backwards compatibility with <=grpc-sdk-v0.16.0-alpha.20
        redisHost: (redisDetails as RedisOptions).host,
        redisPort: (redisDetails as RedisOptions).port,
        redisUsername: (redisDetails as RedisOptions).username,
        redisPassword: (redisDetails as RedisOptions).password,
      });
    }
  }

  initConfigAdminRoutes() {
    this.registerAdminRoutes();
    // Redis may be down now: the state sync registers them later
    this.recoverConfigRoutes().catch(() => {});
  }

  initializeModels() {
    return this.modelsInitializer();
  }

  private async registerModels() {
    // Register all schemas
    const promises = Object.values(models).map(model => {
      const modelInstance = model.getInstance(this.grpcSdk.database!);
      return this.grpcSdk.database!.createSchemaFromAdapter(modelInstance);
    });
    await settleThenThrow(promises);

    // Migrate all schemas
    const migrationPromises = Object.values(models).map(model => {
      const modelInstance = model.getInstance(this.grpcSdk.database!);
      return this.grpcSdk.database!.migrate(modelInstance.name);
    });
    await settleThenThrow(migrationPromises);
  }

  getGrpc(call: GrpcRequest<{ key: string }>, callback: GrpcResponse<{ data: string }>) {
    this._configStorage
      .waitForDbSync()
      .then(() => this.get(call.request.key))
      .then(r => {
        if (!r) {
          return callback(grpcCallbackError(errors.MODULE_CONFIG_NOT_SET));
        }
        callback(null, { data: JSON.stringify(r) });
      })
      .catch(e => callback(grpcCallbackError(e, errors.MODULE_CONFIG_NOT_SET)));
  }

  async get(moduleName: string) {
    return this._configStorage
      .getConfig(moduleName)
      .then(config => config)
      .catch(() => null);
  }

  /**
   * `get` for request paths: when the config is missing in Redis it answers with the last
   * known one (null if none) instead of nothing, and asks for Redis to be repaired.
   * Writers must keep using `get`: "missing" decides whether defaults are stored.
   */
  getForRequest(moduleName: string) {
    return this._configStorage.getConfigForRequest(moduleName);
  }

  /**
   * `seed`: the write stores defaults the module runs with (see markProvisional); every
   * other write is an admin, import or override write that no database copy may replace.
   */
  async set(moduleName: string, moduleConfig: any, seed = false) {
    try {
      await this._configStorage.setConfig(
        moduleName,
        JSON.stringify(moduleConfig),
        true,
        !seed,
      );
      if (moduleName === 'admin') {
        this.grpcSdk.bus!.publish('admin:config:update', JSON.stringify(moduleConfig));
        // Note: Admin module will handle config updates through its own subscription
      }
      return moduleConfig;
    } catch (e) {
      ConduitGrpcSdk.Logger.error(`Could not update "${moduleName}" configuration`);
    }
  }

  async deleteConfig(moduleName: string) {
    await this._configStorage.deleteConfig(moduleName);
  }

  deleteConfigGrpc(
    call: GrpcRequest<{ key: string }>,
    callback: GrpcResponse<Record<string, never>>,
  ) {
    const callerModule = call.metadata!.get('module-name')![0] as string;
    const { key } = call.request;
    if (
      callerModule !== 'communications' ||
      !LEGACY_COMMUNICATIONS_CONFIG_KEYS.has(key)
    ) {
      return callback(grpcCallbackError(errors.CONFIG_DELETE_FORBIDDEN));
    }
    this.deleteConfig(key)
      .then(() => callback(null, {}))
      .catch((e: unknown) => callback(grpcCallbackError(e, errors.CONFIG_DELETE_FAILED)));
  }

  async configureModule(
    call: GrpcRequest<UpdateConfigRequest>,
    callback: GrpcCallback<UpdateConfigResponse>,
  ) {
    const moduleName = call.metadata!.get('module-name')![0] as string;
    try {
      let config = JSON.parse(call.request.config);
      let configChanged = true;
      const configSchema = JSON.parse(call.request.schema);
      parseConfigSchema(configSchema);
      await this._configStorage.waitForDbSync();
      if (call.request.override) {
        await this.set(moduleName, config);
      } else {
        let existingConfig = await this.get(moduleName);
        existingConfig = await this.applyDbConfigPreference(moduleName, existingConfig);
        if (!existingConfig) {
          // Redis lost the key: core's last known or the database copy comes back (and
          // is announced) and wins over what the module runs with. Read again whatever
          // the answer was: the periodic repair or another configure may have restored
          // it meanwhile, and the module's live config must not overwrite that.
          await this._configStorage.restoreMissingConfig(moduleName);
          existingConfig = await this.get(moduleName);
        }
        if (!existingConfig) {
          // the database may just not be registered yet: its copy must win later
          this._configStorage.markProvisional(moduleName);
          await this.set(moduleName, config, true);
        }
        ({ merged: config, changed: configChanged } = await this.mergeIntoStoredConfig(
          moduleName,
          config,
        ));
      }
      // a repeated configure (module re-registering after Redis lost its state)
      // re-creates the module's config routes and state entry, unless nothing changed
      const reregister = needsConfigRouteRegistration({
        override: !!call.request.override,
        configChanged,
        routesRegistered: this.configRoutesRegistered.has(moduleName),
        previousSchema: this.configSchemas.get(moduleName),
        schema: configSchema,
      });
      this.configSchemas.set(moduleName, configSchema);
      if (reregister) {
        this.registerConfigRoutes(moduleName, configSchema);
        this.updateState(moduleName, configSchema, false, true).catch(() => {});
      } else {
        // the state entry may still be missing (Redis lost it): put it back, only then
        this.updateState(moduleName, configSchema, true).catch(() => {});
      }
      return callback(null, { result: JSON.stringify(config) });
    } catch (e) {
      return callback(grpcCallbackError(e, errors.CONFIG_UPDATE_FAILED));
    }
  }

  async configurePackage(moduleName: string, config: any, schema: any) {
    let existingConfig = await this.get(moduleName);
    existingConfig = await this.applyDbConfigPreference(moduleName, existingConfig);
    if (!existingConfig) {
      this._configStorage.markProvisional(moduleName);
      await this.set(moduleName, config, true);
    }
    parseConfigSchema(schema);
    this.registerConfigRoutes(moduleName, schema);
    return await this.addFieldsToModule(moduleName, config);
  }

  async addFieldsToModule(moduleName: string, moduleConfig: any) {
    return (await this.mergeIntoStoredConfig(moduleName, moduleConfig)).merged;
  }

  private async mergeIntoStoredConfig(moduleName: string, moduleConfig: any) {
    const existingConfig = await this._configStorage.getConfig(moduleName);
    const { merged, changed } = mergeWithStoredConfig(moduleConfig, existingConfig);
    // modules replay `configure` after every core rollout: an unchanged config is not
    // a new version (no write, no database mirror, no announcement)
    if (changed) {
      await this._configStorage.setConfig(moduleName, JSON.stringify(merged));
    }
    return { merged, changed };
  }

  async isModuleUp(moduleName: string) {
    const module = ServiceRegistry.getInstance().getModule(moduleName);
    if (!module) return false;
    try {
      await this.grpcSdk.isModuleUp(moduleName, module.address);
    } catch (e) {
      return false;
    }
    return true;
  }

  private async applyDbConfigPreference(moduleName: string, existingConfig: any) {
    if (!this.grpcSdk.isAvailable('database')) {
      return existingConfig;
    }
    let configModel: ReturnType<typeof models.Config.getInstance>;
    try {
      configModel = models.Config.getInstance();
    } catch {
      return existingConfig;
    }
    const meta = await this._configStorage.getConfigVersionMeta(moduleName);
    const dbDoc = await configModel.findOne({ name: moduleName }).catch(() => null);
    if (dbDoc?.config == null) {
      return existingConfig;
    }
    const dbVersion = dbDoc.version ?? 0;
    const preferDb =
      !existingConfig ||
      dbVersion > meta.version ||
      (!meta.explicit && dbVersion >= meta.version);
    if (!preferDb) {
      return existingConfig;
    }
    await this._configStorage.setConfigAtVersion(
      moduleName,
      JSON.stringify(dbDoc.config),
      dbVersion,
      true,
    );
    return dbDoc.config;
  }

  private registerAdminRoutes() {
    // Note: Admin routes will be registered by the admin module itself
  }

  private registerConfigRoutes(
    moduleName: string,
    configSchema: convict.Config<unknown>,
  ) {
    if (this.adminModule) {
      this.adminModule.registerConfigRoutes(moduleName, configSchema);
      this.configRoutesRegistered.add(moduleName);
      this.registeredSchemas.set(moduleName, normalizeConfigSchema(configSchema));
    }
  }

  private updateState(
    name: string,
    configSchema: convict.Config<any>,
    onlyIfMissing = false,
    announce = false,
  ): Promise<void> {
    // The module's registration writes its own state entry without awaiting it, and with
    // several cores `configure` can reach one that has not seen the registration yet
    // (its bus message or state sync is still on the way): retry for a few seconds
    // before giving up, so the config schema is not silently lost. Fire and forget.
    return retryBounded(
      () =>
        this.grpcSdk.state!.modifyState(async (existingState: Indexable) => {
          return upsertModuleSchemaInState(existingState, {
            name,
            fallbackUrl: ServiceRegistry.getInstance().getModule(name)?.address,
            configSchema,
            onlyIfMissing,
          });
        }),
      {
        attempts: UPDATE_STATE_ATTEMPTS,
        delayMs: UPDATE_STATE_RETRY_MS,
        isStopped: () => this.stopped,
        onRetry: (attempt, error) =>
          ConduitGrpcSdk.Logger.warn(
            `Config-manager: updating ${name} state failed (attempt ${attempt}/${UPDATE_STATE_ATTEMPTS}), retrying: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
      },
    )
      .then(() => {
        ConduitGrpcSdk.Logger.log(`Config-manager: Updated state for ${name}`);
        // tells the other cores to register the config routes now (best effort: their
        // state sync does it otherwise)
        if (announce) {
          try {
            this.grpcSdk.bus!.publish(
              'config',
              JSON.stringify({ type: 'config-schema-updated', name }),
            );
          } catch {
            // the state sync of the other cores covers it
          }
        }
      })
      .catch(e => {
        ConduitGrpcSdk.Logger.error(e);
        ConduitGrpcSdk.Logger.error(`Config-manager: Failed to update ${name} state`);
      });
  }
}

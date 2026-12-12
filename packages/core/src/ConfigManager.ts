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
import path from 'path';
import { ServiceDiscovery } from './service-discovery/index.js';
import { ConfigStorage } from './storage/index.js';
import parseConfigSchema from './utils/index.js';
import { IModuleConfig } from './interfaces/IModuleConfig.js';
import convict from 'convict';
import { merge } from 'lodash-es';
import { GrpcServer } from '@conduitplatform/module-tools';
import { RedisOptions } from 'ioredis';
import { ServiceRegistry } from './service-discovery/ServiceRegistry.js';
import { fileURLToPath } from 'node:url';
import { settleThenThrow } from './utils/settleThenThrow.js';
import { createModelsInitializer } from './utils/createModelsInitializer.js';

const LEGACY_COMMUNICATIONS_CONFIG_KEYS = new Set(['email', 'pushNotifications', 'sms']);

export default class ConfigManager {
  grpcSdk: ConduitGrpcSdk;
  private readonly serviceDiscovery: ServiceDiscovery;
  private _configStorage: ConfigStorage;
  private adminModule: any;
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
  }

  setAdminModule(adminModule: any) {
    this.adminModule = adminModule;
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

  async initialize(server: GrpcServer) {
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = path.dirname(__filename);

    await server.addService(
      path.resolve(__dirname, './core.proto'),
      'conduit.core.Config',
      {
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
      },
    );
    this.serviceDiscovery.beginMonitors();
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
    this.recoverConfigRoutes();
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

  async set(moduleName: string, moduleConfig: any) {
    try {
      await this._configStorage.setConfig(moduleName, JSON.stringify(moduleConfig));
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
      const configSchema = JSON.parse(call.request.schema);
      parseConfigSchema(configSchema);
      await this._configStorage.waitForDbSync();
      if (call.request.override) {
        await this.set(moduleName, config);
      } else {
        let existingConfig = await this.get(moduleName);
        existingConfig = await this.applyDbConfigPreference(moduleName, existingConfig);
        if (!existingConfig) {
          await this.set(moduleName, config);
        }
        config = await this.addFieldsToModule(moduleName, config);
      }
      this.registerConfigRoutes(moduleName, configSchema);
      this.updateState(moduleName, configSchema);
      return callback(null, { result: JSON.stringify(config) });
    } catch (e) {
      return callback(grpcCallbackError(e, errors.CONFIG_UPDATE_FAILED));
    }
  }

  async configurePackage(moduleName: string, config: any, schema: any) {
    let existingConfig = await this.get(moduleName);
    existingConfig = await this.applyDbConfigPreference(moduleName, existingConfig);
    if (!existingConfig) {
      await this.set(moduleName, config);
    }
    parseConfigSchema(schema);
    this.registerConfigRoutes(moduleName, schema);
    return await this.addFieldsToModule(moduleName, config);
  }

  async addFieldsToModule(moduleName: string, moduleConfig: any) {
    const existingConfig = await this._configStorage.getConfig(moduleName);
    const mergedConfig = merge(moduleConfig, existingConfig);
    await this._configStorage.setConfig(moduleName, JSON.stringify(mergedConfig));
    return mergedConfig;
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
    }
  }

  private updateState(name: string, configSchema: convict.Config<any>) {
    this.grpcSdk
      .state!.modifyState(async (existingState: Indexable) => {
        const state = existingState ?? {};
        const module = state.modules.find((module: IModuleConfig) => {
          return module.name === name;
        });
        if (!module) {
          throw new Error(`Config-manager: ${name} not found in state`);
        }
        state.modules = [
          ...state.modules.filter((module: IModuleConfig) => module.name !== name),
          {
            ...module,
            configSchema,
          },
        ];
        return state;
      })
      .then(() => {
        ConduitGrpcSdk.Logger.log(`Config-manager: Updated state for ${name}`);
      })
      .catch(e => {
        ConduitGrpcSdk.Logger.error(e);
        ConduitGrpcSdk.Logger.error(`Config-manager: Failed to update ${name} state`);
      });
  }
}

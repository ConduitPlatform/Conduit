// Removed ConduitCommons import - now using core directly
import { ConduitGrpcSdk, type FindManyOptions } from '@conduitplatform/grpc-sdk';
import * as models from '../models/index.js';
import { ServiceDiscovery } from '../service-discovery/index.js';
import { ServiceRegistry } from '../service-discovery/ServiceRegistry.js';
import { parseConfigBusMessage } from '../configBus.js';
import { isRemoteReconcileStale } from '../utils/reconcileFlag.js';
import { shouldWaitForDbSync } from '../utils/dbSyncWait.js';
import { RetryStoppedError } from '../utils/retryUntilSuccess.js';

export type ConfigVersionMeta = { version: number; explicit: boolean };

export class ConfigStorage {
  toBeReconciled: string[] = [];
  reconciling: boolean = false;
  // this core is running the reconcile itself (its own bus echo is not a remote one)
  private localReconciling = false;
  private remoteReconcilingSince?: number;
  private warnedStaleReconcile = false;
  private reconcileInterval?: NodeJS.Timeout;
  private stopped = false;
  private onProcessExit?: () => void;
  private resolveDbSync!: () => void;
  private dbSyncDeadline?: NodeJS.Timeout;
  /**
   * Resolves once the first database -> Redis config sync has succeeded, or when the
   * deadline started by startDbSyncDeadline passes, whichever comes first. The
   * deadline is shared by all waiters: while initialization keeps failing they wait
   * for it once in total, not once per call.
   */
  readonly dbSynced: Promise<void> = new Promise(resolve => {
    this.resolveDbSync = resolve;
  });

  constructor(
    private readonly core: any,
    private readonly grpcSdk: ConduitGrpcSdk,
    private readonly serviceDiscovery: ServiceDiscovery,
  ) {
    this.highAvailability();
  }

  /**
   * Runs the initial DB -> Redis sync. Rejects when it fails so that the caller can
   * retry: the reconcile monitor is not started, and `dbSynced` is not resolved by
   * the sync, until one has succeeded.
   */
  async onDatabaseAvailable() {
    if (this.stopped) throw new RetryStoppedError();
    try {
      await this.firstSync();
    } catch (e) {
      this.changeState(false);
      ConduitGrpcSdk.Logger.error('Reconciliation with db failed!');
      throw e;
    }
    ConduitGrpcSdk.Logger.log('Reconciliation with db successful');
    this.changeState(false);
    this.reconcileMonitor();
    this.resolveDbSync();
  }

  /**
   * Shutdown: the reconcile monitor and the db-sync deadline stop, and no reconcile or
   * initial sync starts from now on, so nothing writes to the database or Redis in the
   * background. Final. Waiters on `dbSynced` are released (they would otherwise only be
   * released by the deadline timer, which no longer fires).
   */
  stop() {
    this.stopped = true;
    if (this.reconcileInterval) clearInterval(this.reconcileInterval);
    this.reconcileInterval = undefined;
    if (this.onProcessExit) process.removeListener('exit', this.onProcessExit);
    this.onProcessExit = undefined;
    clearTimeout(this.dbSyncDeadline);
    this.dbSyncDeadline = undefined;
    this.resolveDbSync();
  }

  /**
   * Called when the first attempt to initialize the database models starts. Past
   * the deadline, config reads stop waiting for a sync that keeps failing (the
   * database is unreachable, or a migration is broken): they would read the same
   * Redis after their own timeout anyway. Until then they wait, because a database
   * that is merely slow to come up is normally synced within seconds.
   */
  startDbSyncDeadline(deadlineMs = 30_000) {
    if (this.stopped) return;
    // replaces a deadline that a waiting read started early (see waitForDbSync)
    clearTimeout(this.dbSyncDeadline);
    // unref: must not keep the process alive during shutdown.
    this.dbSyncDeadline = setTimeout(() => this.resolveDbSync(), deadlineMs);
    this.dbSyncDeadline.unref();
  }

  /**
   * Once the database is registered, wait for `dbSynced` (at most `timeoutMs`), so
   * module config reads don't observe a Redis that has not been populated from the
   * DB yet (e.g. a fresh/flushed Redis after an upgrade). Registered, not serving: the
   * database registers as not serving and turns serving after its migrations. Returns
   * at once when the database is not registered. A database that stays registered but
   * never serves cannot hold reads up for long: the first wait also starts the shared
   * deadline (replaced when the models initialization really starts), after which no
   * read waits any more.
   */
  async waitForDbSync(timeoutMs = 30_000) {
    if (
      !shouldWaitForDbSync({
        databaseRegistered: !!ServiceRegistry.getInstance().getModule('database'),
      })
    ) {
      return;
    }
    if (!this.dbSyncDeadline) this.startDbSyncDeadline(timeoutMs);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.dbSynced,
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    clearTimeout(timer);
  }

  highAvailability() {
    this.grpcSdk.bus!.subscribe('config', (message: string) => {
      const parsed = parseConfigBusMessage(message);
      switch (parsed.kind) {
        case 'reconcile':
          this.reconciling = parsed.state === 'reconciling';
          if (!this.localReconciling) {
            this.remoteReconcilingSince = this.reconciling ? Date.now() : undefined;
            if (!this.reconciling) this.warnedStaleReconcile = false;
          }
          return;
        case 'module-health':
        case 'serving-modules-update':
        case 'unknown':
        case 'invalid':
        case 'ignore':
          return;
        default: {
          const _exhaustive: never = parsed;
          return _exhaustive;
        }
      }
    });
  }

  changeState(reconciling: boolean) {
    this.reconciling = reconciling;
    this.localReconciling = reconciling;
    this.remoteReconcilingSince = undefined;
    this.grpcSdk.bus!.publish('config', reconciling ? 'reconciling' : 'reconcile-done');
  }

  versionKey(moduleName: string) {
    return `moduleConfigs.${moduleName}:version`;
  }

  async getConfigVersionMeta(moduleName: string): Promise<ConfigVersionMeta> {
    const raw = await this.grpcSdk.state!.getKey(this.versionKey(moduleName));
    if (raw == null || raw === '') {
      return { version: 0, explicit: false };
    }
    const parsed = parseInt(String(raw), 10);
    return { version: Number.isFinite(parsed) ? parsed : 0, explicit: true };
  }

  async getConfigVersion(moduleName: string): Promise<number> {
    const meta = await this.getConfigVersionMeta(moduleName);
    return meta.version;
  }

  async firstSync() {
    this.changeState(true);
    const configDocs = await models.Config.getInstance().findMany({});
    if (configDocs.length === 0) {
      // flush redis stored configuration to the database
      let moduleConfig;
      for (const key of ServiceRegistry.getInstance().getRegisteredModules()) {
        try {
          moduleConfig = await this.getConfig(key, false);
          const version = await this.getConfigVersion(key);
          await models.Config.getInstance().create({
            name: key,
            config: moduleConfig,
            version,
          });
        } catch {}
      }
      for (const key of ['core', 'admin']) {
        try {
          moduleConfig = await this.getConfig(key, false);
          const version = await this.getConfigVersion(key);
          await models.Config.getInstance().create({
            name: key,
            config: moduleConfig,
            version,
          });
        } catch {}
      }
    } else {
      for (const config of configDocs) {
        const dbVersion = config.version ?? 0;
        let redisVersion = 0;
        let redisConfig: unknown;
        try {
          redisConfig = await this.getConfig(config.name, false);
          redisVersion = await this.getConfigVersion(config.name);
        } catch {
          redisConfig = null;
        }

        if (!redisConfig || dbVersion >= redisVersion) {
          await this.grpcSdk.state!.setKey(
            `moduleConfigs.${config.name}`,
            JSON.stringify(config.config),
          );
          await this.grpcSdk.state!.setKey(
            this.versionKey(config.name),
            String(dbVersion),
          );
        } else {
          await models.Config.getInstance().findByIdAndUpdate(config._id, {
            config: redisConfig,
            version: redisVersion,
          });
        }
      }
    }
    // Update Admin and all active modules
    const registeredModules = ServiceRegistry.getInstance().getRegisteredModules();
    const moduleConfigs = await models.Config.getInstance().findMany({}, {
      readPreference: 'primary',
    } satisfies FindManyOptions);
    for (const config of moduleConfigs) {
      if (config.name === 'core') continue;
      if (config.name === 'admin') {
        // Note: Admin config updates are handled through the admin module's own subscription
        continue;
      }
      if (registeredModules.includes(config.name)) {
        this.grpcSdk.bus!.publish(
          `${config.name}:config:update`,
          JSON.stringify(config.config),
        );
      }
    }
  }

  reconcileMonitor() {
    if (this.reconcileInterval || this.stopped) return;
    const reconciliationInterval = (this.reconcileInterval = setInterval(
      () => {
        if (
          !this.stopped &&
          this.grpcSdk.isAvailable('database') &&
          this.toBeReconciled.length > 0
        ) {
          this.reconcile();
        }
        // add a random extra amount to mitigate race-conditions,
        // between core instances
      },
      1500 + Math.floor(Math.random() * 300),
    ));

    this.onProcessExit = () => clearInterval(reconciliationInterval);
    process.on('exit', this.onProcessExit);
  }

  reconcile() {
    if (this.stopped) return;
    this.changeState(true);
    const promises = this.toBeReconciled.map(moduleName => {
      return Promise.all([
        this.getConfig(moduleName, false),
        this.getConfigVersion(moduleName),
      ]).then(async ([config, version]) => {
        const moduleConfig = await models.Config.getInstance().findOne({
          name: moduleName,
        });
        if (moduleConfig) {
          await models.Config.getInstance().findByIdAndUpdate(moduleConfig._id, {
            config: config,
            version,
          });
        } else {
          await models.Config.getInstance().create({
            name: moduleName,
            config: config,
            version,
          });
        }
      });
    });
    Promise.all(promises)
      .then(() => {
        ConduitGrpcSdk.Logger.log('Module configurations reconciled!');
        this.toBeReconciled = [];
        this.changeState(false);
      })
      .catch(e => {
        ConduitGrpcSdk.Logger.error('Module configurations failed to reconcile!');
        ConduitGrpcSdk.Logger.error(e);
        this.changeState(false);
      });
  }

  async waitForReconcile() {
    while (this.reconciling) {
      if (
        isRemoteReconcileStale({
          localReconciling: this.localReconciling,
          remoteSince: this.remoteReconcilingSince,
          now: Date.now(),
        })
      ) {
        // the matching reconcile-done was lost: do not block config access forever
        if (!this.warnedStaleReconcile) {
          this.warnedStaleReconcile = true;
          ConduitGrpcSdk.Logger.warn(
            'Ignoring a remote reconcile that has not finished for over 15s',
          );
        }
        this.reconciling = false;
        this.remoteReconcilingSince = undefined;
        break;
      }
      await new Promise(resolve => {
        setTimeout(resolve, 200);
      });
    }
  }

  async getConfig(moduleName: string, waitReconcile: boolean = true) {
    if (waitReconcile) {
      await this.waitForReconcile();
    }

    const config: string | null = await this.grpcSdk.state!.getKey(
      `moduleConfigs.${moduleName}`,
    );
    if (!config) {
      throw new Error('Config not found for ' + moduleName);
    }
    return JSON.parse(config);
  }

  async setConfigAtVersion(
    moduleName: string,
    config: string,
    version: number,
    waitReconcile: boolean = true,
  ) {
    if (waitReconcile) {
      await this.waitForReconcile();
    }
    await this.grpcSdk.state!.setKey(`moduleConfigs.${moduleName}`, config);
    await this.grpcSdk.state!.setKey(this.versionKey(moduleName), String(version));
  }

  async setConfig(moduleName: string, config: string, waitReconcile: boolean = true) {
    if (waitReconcile) {
      await this.waitForReconcile();
    }
    const meta = await this.getConfigVersionMeta(moduleName);
    let currentVersion = meta.version;
    if (this.grpcSdk.isAvailable('database')) {
      try {
        const dbDoc = await models.Config.getInstance()
          .findOne({ name: moduleName })
          .catch(() => null);
        if (dbDoc) {
          currentVersion = Math.max(currentVersion, dbDoc.version ?? 0);
        }
      } catch {
        // Config model singleton not yet initialized (initializeModels pending)
      }
    }
    const newVersion = currentVersion + 1;
    await this.grpcSdk.state!.setKey(`moduleConfigs.${moduleName}`, config);
    await this.grpcSdk.state!.setKey(this.versionKey(moduleName), String(newVersion));
    if (!this.toBeReconciled.includes(moduleName) && waitReconcile) {
      this.toBeReconciled.push(moduleName);
    }
  }

  async deleteConfig(moduleName: string) {
    await this.waitForReconcile();
    await this.grpcSdk.state!.clearKey(`moduleConfigs.${moduleName}`);
    await this.grpcSdk.state!.clearKey(this.versionKey(moduleName));
    this.toBeReconciled = this.toBeReconciled.filter(name => name !== moduleName);
    if (this.grpcSdk.isAvailable('database')) {
      try {
        await models.Config.getInstance().deleteOne({ name: moduleName });
      } catch {
        // Config model singleton not yet initialized (initializeModels pending)
      }
    }
  }
}

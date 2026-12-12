// Removed ConduitCommons import - now using core directly
import { ConduitGrpcSdk, type FindManyOptions } from '@conduitplatform/grpc-sdk';
import * as models from '../models/index.js';
import { ServiceDiscovery } from '../service-discovery/index.js';
import { ServiceRegistry } from '../service-discovery/ServiceRegistry.js';
import { parseConfigBusMessage } from '../configBus.js';
import { isRemoteReconcileStale } from '../utils/reconcileFlag.js';
import { shouldWaitForDbSync } from '../utils/dbSyncWait.js';
import { RetryStoppedError } from '../utils/retryUntilSuccess.js';
import {
  createLastKnownConfigs,
  parseVersionKey,
  planConfigRepair,
  type ConfigRepairInput,
  type StoredConfig,
} from '../utils/configRepair.js';
import { readConfigWithFallback } from '../utils/configFallback.js';
import { createFailureLogThrottle } from '../utils/failureLogThrottle.js';
import { createRearmingLoop } from '../utils/rearmingLoop.js';
import { readMonitorConfig } from '../utils/moduleHealthState.js';
import { withTimeout } from '../utils/withTimeout.js';

const REPAIR_TIMEOUT_MS = 5000;
// a repair requested by a failing read or by Redis reconnecting must not run in a loop
const REPAIR_MIN_GAP_MS = 2000;
// core's own configs are repaired even when they are not modules
const OWN_CONFIGS = ['core', 'admin'];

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
  private dbSyncSettled = false;
  // names seeded with module defaults before the first database sync: the database
  // copy wins over them, see markProvisional
  private readonly provisional = new Set<string>();
  private readonly lastKnown = createLastKnownConfigs();
  private readonly readWarnings = createFailureLogThrottle(60_000);
  private repairLoop?: ReturnType<typeof createRearmingLoop>;
  private repairClient?: {
    set(...args: any[]): Promise<unknown>;
    on(event: string, listener: () => void): unknown;
    disconnect(): void;
  };
  private repairRunning = false;
  private lastRepairAt = 0;
  private repairFailing = false;
  /**
   * Resolves once the first database -> Redis config sync has succeeded, or when the
   * deadline started by startDbSyncDeadline passes, whichever comes first. The
   * deadline is shared by all waiters: while initialization keeps failing they wait
   * for it once in total, not once per call.
   */
  readonly dbSynced: Promise<void> = new Promise(resolve => {
    this.resolveDbSync = () => {
      this.dbSyncSettled = true;
      resolve();
    };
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
    this.repairLoop?.stop();
    this.repairClient?.disconnect();
    this.repairClient = undefined;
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

        // a config seeded from module defaults before this sync (the database was not
        // registered yet when its module configured) must not win by version
        if (
          !redisConfig ||
          dbVersion >= redisVersion ||
          this.provisional.has(config.name)
        ) {
          this.lastKnown.remember(config.name, JSON.stringify(config.config), dbVersion);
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
    this.provisional.clear();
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

  /**
   * Anti-entropy for the config keys, like the registry sync of the service discovery:
   * Redis can lose its keys at runtime, and nothing else rewrites them. Runs on the same
   * interval (SERVICE_STATE_SYNC_INTERVAL_MS, 0 disables), when Redis reconnects, and
   * when a request finds a config missing. Idempotent.
   */
  beginConfigRepair() {
    if (this.repairLoop || this.stopped) return;
    try {
      // a dedicated connection with the state's key prefix: it reports reconnects
      // (the state client is private to the SDK) and writes with SET NX
      const client = this.grpcSdk.redisManager.getClient({
        keyPrefix: `${this.grpcSdk.name}_`,
      }) as unknown as NonNullable<ConfigStorage['repairClient']>;
      client.on('ready', () => this.requestRepair());
      // an error event without a listener would throw; the SDK logs outages itself
      client.on('error', () => {});
      this.repairClient = client;
    } catch (e) {
      ConduitGrpcSdk.Logger.warn(
        `Config repair: no Redis connection to watch, timer only: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
    const intervalMs = readMonitorConfig(process.env).stateSyncIntervalMs;
    if (intervalMs <= 0) return;
    this.repairLoop = createRearmingLoop({
      run: () => this.runRepair(),
      intervalMs,
      onError: error => this.reportRepairFailure(error),
    });
    this.repairLoop.start();
  }

  /** Asks for a repair soon; at most one at a time and one per REPAIR_MIN_GAP_MS. */
  requestRepair() {
    if (this.stopped || this.repairRunning) return;
    if (Date.now() - this.lastRepairAt < REPAIR_MIN_GAP_MS) return;
    this.runRepair().catch(error => this.reportRepairFailure(error));
  }

  private reportRepairFailure(error: unknown) {
    // once per outage, not every interval
    if (this.stopped || this.repairFailing) return;
    this.repairFailing = true;
    ConduitGrpcSdk.Logger.error(
      `Config repair failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  private async runRepair() {
    if (this.stopped || this.repairRunning) return;
    // until the first database sync the Redis content is not settled yet; the sync
    // itself fills Redis from the database
    if (
      !this.dbSyncSettled &&
      shouldWaitForDbSync({
        databaseRegistered: !!ServiceRegistry.getInstance().getModule('database'),
      })
    ) {
      return;
    }
    if (this.reconciling) return;
    this.repairRunning = true;
    this.lastRepairAt = Date.now();
    try {
      const repaired = await this.repairConfigs();
      if (repaired.length > 0) {
        ConduitGrpcSdk.Logger.warn(
          `Config repair: restored missing Redis keys for ${repaired.join(', ')}`,
        );
      }
      if (this.repairFailing) {
        ConduitGrpcSdk.Logger.log('Config repair recovered');
        this.repairFailing = false;
      }
    } finally {
      this.repairRunning = false;
    }
  }

  /** Rewrites missing config keys of core, admin and the registered modules. */
  async repairConfigs(): Promise<string[]> {
    const names = [
      ...new Set([
        ...OWN_CONFIGS,
        ...ServiceRegistry.getInstance().getRegisteredModules(),
      ]),
    ];
    const state = this.grpcSdk.state!;
    const inputs: ConfigRepairInput[] = await withTimeout(
      'reading config keys',
      () =>
        Promise.all(
          names.map(async name => {
            const [config, version] = await Promise.all([
              state.getKey(`moduleConfigs.${name}`),
              state.getKey(this.versionKey(name)),
            ]);
            const parsedVersion = parseVersionKey(version);
            // keep the fallback of the missing case up to date while Redis is healthy
            if (config) this.lastKnown.remember(name, config, parsedVersion ?? undefined);
            return {
              name,
              redis: { config, version: parsedVersion },
              memory: this.lastKnown.recall(name),
            };
          }),
        ),
      REPAIR_TIMEOUT_MS,
    );
    const needsMirror = (input: ConfigRepairInput) =>
      !input.redis.config || input.redis.version === null;
    if (inputs.some(needsMirror)) {
      const mirror = await this.readMirror(inputs.filter(needsMirror).map(i => i.name));
      for (const input of inputs) input.mirror = mirror.get(input.name);
    }
    const actions = planConfigRepair(inputs);
    const repaired: string[] = [];
    for (const action of actions) {
      if (this.stopped) break;
      const written = await withTimeout(
        `restoring config ${action.name}`,
        () => this.writeRepair(action),
        REPAIR_TIMEOUT_MS,
      );
      if (written) {
        repaired.push(`${action.name} (${action.source})`);
        this.lastKnown.remember(action.name, action.config, action.version);
      }
    }
    return repaired;
  }

  private async readMirror(names: string[]): Promise<Map<string, StoredConfig>> {
    const mirror = new Map<string, StoredConfig>();
    if (!this.grpcSdk.isAvailable('database')) return mirror;
    try {
      const docs = await withTimeout(
        'reading config mirror',
        () => models.Config.getInstance().findMany({}),
        REPAIR_TIMEOUT_MS,
      );
      for (const doc of docs) {
        if (names.includes(doc.name) && doc.config != null) {
          mirror.set(doc.name, {
            config: JSON.stringify(doc.config),
            version: doc.version ?? 0,
          });
        }
      }
    } catch {
      // database not usable now (or models not initialized): memory is the fallback
    }
    return mirror;
  }

  /** True when this call wrote the config (or version) key. */
  private async writeRepair(action: {
    name: string;
    config: string;
    version: number;
    writeConfig: boolean;
    writeVersion: boolean;
  }) {
    const key = `moduleConfigs.${action.name}`;
    if (action.writeConfig) {
      if (this.repairClient) {
        // NX: a value written by another core since the plan was made is newer
        const result = await this.repairClient.set(key, action.config, 'NX');
        if (result !== 'OK') return false;
      } else {
        if (await this.grpcSdk.state!.getKey(key)) return false;
        await this.grpcSdk.state!.setKey(key, action.config);
      }
    }
    if (action.writeVersion) {
      const versionKey = this.versionKey(action.name);
      const current = parseVersionKey(await this.grpcSdk.state!.getKey(versionKey));
      if (current === null || current < action.version) {
        await this.grpcSdk.state!.setKey(versionKey, String(action.version));
      }
    }
    return true;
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
    const parsed = JSON.parse(config);
    this.lastKnown.remember(moduleName, config);
    return parsed;
  }

  /**
   * For reads on a request path: never throws. A missing or unreadable config yields the
   * last known one (null when there is none: the caller applies its defaults), with one
   * warning per minute, and asks for a repair of Redis.
   */
  getConfigForRequest(moduleName: string) {
    return readConfigWithFallback<any>({
      name: moduleName,
      read: () => this.getConfig(moduleName),
      recall: () => {
        const known = this.lastKnown.recall(moduleName);
        return known ? JSON.parse(known.config) : undefined;
      },
      remember: () => {},
      throttle: this.readWarnings,
      now: Date.now,
      warn: message => ConduitGrpcSdk.Logger.warn(message),
      info: message => ConduitGrpcSdk.Logger.log(message),
      onUnreadable: () => this.requestRepair(),
    });
  }

  /**
   * The module's config is being seeded from its defaults before the first database sync
   * could run: the database copy, if it has one, takes precedence in that sync.
   */
  markProvisional(moduleName: string) {
    if (!this.dbSyncSettled) this.provisional.add(moduleName);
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
    this.lastKnown.remember(moduleName, config, version);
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
    this.lastKnown.remember(moduleName, config, newVersion);
    if (!this.toBeReconciled.includes(moduleName) && waitReconcile) {
      this.toBeReconciled.push(moduleName);
    }
  }

  async deleteConfig(moduleName: string) {
    await this.waitForReconcile();
    await this.grpcSdk.state!.clearKey(`moduleConfigs.${moduleName}`);
    await this.grpcSdk.state!.clearKey(this.versionKey(moduleName));
    this.toBeReconciled = this.toBeReconciled.filter(name => name !== moduleName);
    this.lastKnown.forget(moduleName);
    if (this.grpcSdk.isAvailable('database')) {
      try {
        await models.Config.getInstance().deleteOne({ name: moduleName });
      } catch {
        // Config model singleton not yet initialized (initializeModels pending)
      }
    }
  }
}

// Removed ConduitCommons import - now using core directly
import { ConduitGrpcSdk, type FindManyOptions } from '@conduitplatform/grpc-sdk';
import * as models from '../models/index.js';
import { ServiceDiscovery } from '../service-discovery/index.js';
import { ServiceRegistry } from '../service-discovery/ServiceRegistry.js';
import { parseConfigBusMessage } from '../configBus.js';
import { isRemoteReconcileStale } from '../utils/reconcileFlag.js';
import { shouldWaitForDbSync } from '../utils/dbSyncWait.js';
import {
  createFirstSyncState,
  decideFirstSyncCopy,
  shouldAdoptDatabaseConfig,
} from '../utils/firstSyncState.js';
import { RetryStoppedError } from '../utils/retryUntilSuccess.js';
import {
  createLastKnownConfigs,
  decideReconcileWrite,
  parseVersionKey,
  isClusterClient,
  readConfigWithVersion,
  RAISE_VERSION_SCRIPT,
  runConfigRepair,
  type RepairStore,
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
  // the wait for the first sync timed out: the database did not become usable in time
  private dbSyncDeadlinePassed = false;
  // names seeded with module defaults before the first database sync (the database
  // copy wins over them, see markProvisional), and whether that sync really ran
  private readonly firstSyncState = createFirstSyncState();
  /**
   * Called after the first sync with every config that was seeded from defaults and
   * replaced by the database copy, so this process can switch to what is stored now.
   */
  onProvisionalReplaced?: (name: string, config: unknown) => void;
  private readonly lastKnown = createLastKnownConfigs();
  private readonly readWarnings = createFailureLogThrottle(60_000);
  private repairLoop?: ReturnType<typeof createRearmingLoop>;
  private repairClient?: {
    set(...args: any[]): Promise<unknown>;
    mget(...keys: string[]): Promise<(string | null)[]>;
    eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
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
    this.resolveDbSync = () => resolve();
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
    this.firstSyncState.completeFirstSync();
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
    this.dbSyncDeadline = setTimeout(() => {
      this.dbSyncDeadlinePassed = true;
      this.resolveDbSync();
    }, deadlineMs);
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
        case 'config-schema-updated':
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
    const provisional = this.firstSyncState.snapshot();
    const adopt: { name: string; config: unknown }[] = [];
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

        const wasProvisional = provisional.has(config.name);
        const decision = decideFirstSyncCopy({
          dbVersion,
          redisConfig,
          redisVersion,
          provisional: wasProvisional,
        });
        if (decision === 'database') {
          this.lastKnown.remember(config.name, JSON.stringify(config.config), dbVersion);
          await this.grpcSdk.state!.setKey(
            `moduleConfigs.${config.name}`,
            JSON.stringify(config.config),
          );
          await this.grpcSdk.state!.setKey(
            this.versionKey(config.name),
            String(dbVersion),
          );
          if (
            shouldAdoptDatabaseConfig({
              decision,
              provisional: wasProvisional,
              previousConfig: redisConfig,
              databaseConfig: config.config,
            })
          ) {
            adopt.push({ name: config.name, config: config.config });
          }
        } else {
          await models.Config.getInstance().findByIdAndUpdate(config._id, {
            config: redisConfig,
            version: redisVersion,
          });
        }
      }
    }
    this.firstSyncState.settle(provisional);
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
    // after the modules were told: core and admin are not in the loop above, and this
    // process (like the others) still runs on what it was seeded with
    for (const { name, config } of adopt) {
      try {
        this.onProvisionalReplaced?.(name, config);
      } catch (e) {
        ConduitGrpcSdk.Logger.error(
          `Could not adopt the stored ${name} config: ${
            e instanceof Error ? e.message : String(e)
          }`,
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
          !this.localReconciling &&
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
    // a config that is saved from here on stays listed for the next reconcile
    const names = this.toBeReconciled;
    this.toBeReconciled = [];
    const promises = names.map(moduleName => {
      return Promise.all([
        this.getConfig(moduleName, false),
        this.getConfigVersion(moduleName),
      ]).then(async ([config, version]) => {
        const moduleConfig = await models.Config.getInstance().findOne({
          name: moduleName,
        });
        const decision = decideReconcileWrite({
          provisional: this.firstSyncState.isUnverified(moduleName),
          version,
          dbVersion: moduleConfig ? (moduleConfig.version ?? 0) : undefined,
        });
        if (decision === 'adopt-database' && moduleConfig) {
          await this.adoptDatabaseConfig(moduleName, moduleConfig);
        } else if (moduleConfig) {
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
        this.firstSyncState.clearUnverified(moduleName);
      });
    });
    Promise.all(promises)
      .then(() => {
        ConduitGrpcSdk.Logger.log('Module configurations reconciled!');
        this.changeState(false);
      })
      .catch(e => {
        this.toBeReconciled = [...new Set([...names, ...this.toBeReconciled])];
        ConduitGrpcSdk.Logger.error('Module configurations failed to reconcile!');
        ConduitGrpcSdk.Logger.error(e);
        this.changeState(false);
      });
  }

  /** The database document is newer than a config written without it: use it. */
  private async adoptDatabaseConfig(
    moduleName: string,
    doc: { config?: unknown; version?: number },
  ) {
    const version = doc.version ?? 0;
    await this.setConfigAtVersion(moduleName, JSON.stringify(doc.config), version, false);
    ConduitGrpcSdk.Logger.warn(
      `Config of ${moduleName} was written while the database was unavailable; the stored version ${version} is kept`,
    );
    if (moduleName === 'admin' || moduleName === 'core') {
      this.onProvisionalReplaced?.(moduleName, doc.config);
    } else {
      this.grpcSdk.bus!.publish(
        `${moduleName}:config:update`,
        JSON.stringify(doc.config),
      );
    }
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
      !this.firstSyncState.repairAllowed(
        !!ServiceRegistry.getInstance().getModule('database'),
        this.dbSyncDeadlinePassed,
      )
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

  /**
   * A module configures and its Redis key is gone: restore core's last known or the
   * database copy first (announcing it like the repair does), so the module's live
   * config only fills in what core knows nothing about. False when nothing was
   * restored, or repair is not allowed yet (see runRepair).
   */
  async restoreMissingConfig(moduleName: string): Promise<boolean> {
    if (
      this.stopped ||
      !this.firstSyncState.repairAllowed(
        !!ServiceRegistry.getInstance().getModule('database'),
        this.dbSyncDeadlinePassed,
      )
    ) {
      return false;
    }
    try {
      const repaired = await this.repairConfigs([moduleName]);
      if (repaired.length > 0) {
        ConduitGrpcSdk.Logger.warn(
          `Config repair: restored missing Redis keys for ${repaired.join(', ')}`,
        );
      }
      return repaired.length > 0;
    } catch (e) {
      ConduitGrpcSdk.Logger.warn(
        `Config repair of ${moduleName} failed: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
      return false;
    }
  }

  /** Rewrites missing config keys of core, admin and the registered modules. */
  async repairConfigs(only?: string[]): Promise<string[]> {
    const names = only ?? [
      ...new Set([
        ...OWN_CONFIGS,
        ...ServiceRegistry.getInstance().getRegisteredModules(),
      ]),
    ];
    const state = this.grpcSdk.state!;
    return runConfigRepair({
      names,
      readRedis: name =>
        readConfigWithVersion(
          {
            // CROSSSLOT on Redis Cluster: the two keys live in different slots
            mget:
              this.repairClient && !isClusterClient(this.repairClient)
                ? (...keys) => this.repairClient!.mget(...keys)
                : undefined,
            getKey: key => state.getKey(key),
          },
          `moduleConfigs.${name}`,
          this.versionKey(name),
        ),
      lastKnown: this.lastKnown,
      readMirror: names => this.readMirror(names),
      store: this.repairStore(),
      // before the first sync a copy from memory must not beat the database one
      onRestored: (name, source) => this.firstSyncState.repairedWithoutSync(name, source),
      guard: (what, op) => withTimeout(what, op, REPAIR_TIMEOUT_MS),
      isStopped: () => this.stopped,
      // running modules (and the other cores' admin) hold what they had; the normal
      // set path tells them the same way
      onRestoredDiffers: (name, config) =>
        this.grpcSdk.bus!.publish(`${name}:config:update`, config),
    });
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

  private repairStore(): RepairStore {
    const state = this.grpcSdk.state!;
    return {
      setConfigIfAbsent: async (name, config) => {
        const key = `moduleConfigs.${name}`;
        if (this.repairClient) {
          const result = await this.repairClient.set(key, config, 'NX');
          return result === 'OK';
        }
        if (await state.getKey(key)) return false;
        await state.setKey(key, config);
        return true;
      },
      raiseVersion: async (name, version) => {
        if (this.repairClient) {
          // one atomic step: a setConfig that raised the version meanwhile is not undone
          await this.repairClient.eval(
            RAISE_VERSION_SCRIPT,
            1,
            this.versionKey(name),
            String(version),
          );
          return;
        }
        // without the dedicated connection only read-then-write is possible
        const versionKey = this.versionKey(name);
        const current = parseVersionKey(await state.getKey(versionKey));
        if (current === null || current < version) {
          await state.setKey(versionKey, String(version));
        }
      },
    };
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
    this.firstSyncState.markProvisional(moduleName);
    // after the first sync the version of what is written next cannot be told from the
    // database when it is unavailable: reconcile must not overwrite a newer document
    // (the first sync state keeps that mark)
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

  /**
   * `explicit`: an admin or override write. It is the newest word, so the database copy
   * must not be adopted over it by the first sync or a reconcile.
   */
  async setConfig(
    moduleName: string,
    config: string,
    waitReconcile: boolean = true,
    explicit: boolean = false,
  ) {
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
    if (explicit) this.firstSyncState.markExplicit(moduleName);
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

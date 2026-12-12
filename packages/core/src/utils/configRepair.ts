import { isDeepStrictEqual } from 'node:util';

/*
 * Decision logic of the config anti-entropy: Redis can lose its keys at runtime (pod
 * replaced without persistence, FLUSHALL, failover to an empty replica) while the
 * database mirror and this core's memory still hold the configs. Kept free of gRPC
 * imports so it can be tested on its own.
 */

export type StoredConfig = { config: string; version: number };

export type RedisConfigState = {
  /** Raw value of `moduleConfigs.<name>`; null/empty when the key is missing. */
  config: string | null | undefined;
  /** Value of `moduleConfigs.<name>:version`; null when the key is missing or unreadable. */
  version: number | null;
};

export type ConfigRepairInput = {
  name: string;
  redis: RedisConfigState;
  /** The database copy, when the database could be read. */
  mirror?: StoredConfig;
  /**
   * What this core last read from or wrote to Redis. `version` is null when the content
   * was seen without its version: such a copy is never compared by version.
   */
  memory?: { config: string; version: number | null };
};

export type ConfigRepairAction = {
  name: string;
  source: 'database' | 'memory';
  config: string;
  /** Null: the source copy never came with a version, so no version key is written. */
  version: number | null;
  /** Redis lacks the config: write it, only if it is still absent (SET NX). */
  writeConfig: boolean;
  /** The version key is missing, or lower than the source's: raise it (never lower it). */
  writeVersion: boolean;
};

/**
 * The database wins a tie and whenever memory has no version (it is the durable copy).
 * A core's memory is only fresher when a change was made here and not mirrored yet, and
 * that is only known from a version that was observed together with that content.
 */
export function pickRepairSource(
  mirror: StoredConfig | undefined,
  memory: { config: string; version: number | null } | undefined,
):
  | { source: 'database' | 'memory'; value: { config: string; version: number | null } }
  | undefined {
  if (mirror && memory) {
    return memory.version !== null && memory.version > mirror.version
      ? { source: 'memory', value: memory }
      : { source: 'database', value: mirror };
  }
  if (mirror) return { source: 'database', value: mirror };
  if (memory) return { source: 'memory', value: memory };
  return undefined;
}

export function sameConfig(a: string, b: string) {
  try {
    return isDeepStrictEqual(JSON.parse(a), JSON.parse(b));
  } catch {
    return false;
  }
}

/**
 * Which Redis keys to rewrite. Only missing data is ever written: a config that is
 * present in Redis is never replaced, whatever its version (it may be newer than both
 * copies here, e.g. changed through another core). A lone missing version key is
 * restored only next to a config that equals the source, so it cannot make a different
 * config look like the source's version.
 */
export function planConfigRepair(inputs: ConfigRepairInput[]): ConfigRepairAction[] {
  const actions: ConfigRepairAction[] = [];
  for (const input of inputs) {
    const picked = pickRepairSource(input.mirror, input.memory);
    if (!picked) continue;
    const { source, value } = picked;
    const redisConfig = input.redis.config;
    if (redisConfig) {
      if (
        input.redis.version === null &&
        value.version !== null &&
        sameConfig(redisConfig, value.config)
      ) {
        actions.push({
          name: input.name,
          source,
          config: value.config,
          version: value.version,
          writeConfig: false,
          writeVersion: true,
        });
      }
      continue;
    }
    actions.push({
      name: input.name,
      source,
      config: value.config,
      version: value.version,
      writeConfig: true,
      writeVersion:
        value.version !== null &&
        (input.redis.version === null || input.redis.version < value.version),
    });
  }
  return actions;
}

export type KnownConfig = { config: string; version: number | null };

/**
 * Last config seen per module, with the version it came with when that is known; the
 * fallback of last resort.
 */
export function createLastKnownConfigs() {
  const known = new Map<string, KnownConfig>();
  return {
    /**
     * `version` omitted: a read that did not look at the version key. The content keeps
     * the version it was seen with only if it is the same content; anything else is
     * unversioned, a version is never attached to content it did not come with.
     */
    remember(name: string, config: string, version?: number) {
      if (version !== undefined) {
        known.set(name, { config, version });
        return;
      }
      const previous = known.get(name);
      known.set(name, {
        config,
        version: previous?.config === config ? previous.version : null,
      });
    },
    recall(name: string): KnownConfig | undefined {
      return known.get(name);
    },
    forget(name: string) {
      known.delete(name);
    },
  };
}

/** Parses a stored version key; null when it is missing or not a number. */
export function parseVersionKey(raw: unknown): number | null {
  if (raw == null || raw === '') return null;
  const parsed = parseInt(String(raw), 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Sets the version key to `ARGV[1]` only when it is missing, unreadable or lower: one
 * atomic step, so a `setConfig` that raised the version to something higher between the
 * repair's read and its write is never lowered again. SET NX alone would not do: the
 * version key can be present but lower than the restored config's (config key lost, a
 * stale version key left behind). Returns 1 when it wrote.
 */
export const RAISE_VERSION_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if (not current) or (tonumber(current) == nil) or (tonumber(current) < tonumber(ARGV[1])) then
  redis.call('SET', KEYS[1], ARGV[1])
  return 1
end
return 0`;

/** The two writes of a repair, as the storage performs them. */
export type RepairStore = {
  /** SET NX: true only when this call wrote the key. */
  setConfigIfAbsent(name: string, config: string): Promise<boolean>;
  /** Atomic "set if missing or lower". */
  raiseVersion(name: string, version: number): Promise<void>;
};

/** True when this call wrote the config (or version) key. */
export async function writeRepair(
  store: RepairStore,
  action: Pick<
    ConfigRepairAction,
    'name' | 'config' | 'version' | 'writeConfig' | 'writeVersion'
  >,
) {
  if (action.writeConfig) {
    // a value written by another core since the plan was made is newer
    if (!(await store.setConfigIfAbsent(action.name, action.config))) return false;
  }
  if (action.writeVersion && action.version !== null) {
    await store.raiseVersion(action.name, action.version);
  }
  return true;
}

export type ConfigRepairDeps = {
  names: string[];
  readRedis(
    name: string,
  ): Promise<{ config: string | null | undefined; version: unknown }>;
  lastKnown: ReturnType<typeof createLastKnownConfigs>;
  /** The database copies of `names`; empty when the database is not usable. */
  readMirror(names: string[]): Promise<Map<string, StoredConfig>>;
  store: RepairStore;
  /** Bounds an operation that can hang during an outage (withTimeout). */
  guard?<T>(what: string, op: () => Promise<T>): Promise<T>;
  isStopped?(): boolean;
  /** A config key was restored from `source`. */
  onRestored?(name: string, source: 'database' | 'memory'): void;
  /** A config was restored and differs from what this core had: tell the modules. */
  onRestoredDiffers(name: string, config: string): void;
};

/** Rewrites missing config keys; returns "name (source)" of each one restored. */
export async function runConfigRepair(deps: ConfigRepairDeps): Promise<string[]> {
  const guard = deps.guard ?? ((_what, op) => op());
  const inputs: ConfigRepairInput[] = await guard('reading config keys', () =>
    Promise.all(
      deps.names.map(async name => {
        const { config, version } = await deps.readRedis(name);
        const parsedVersion = parseVersionKey(version);
        // keep the fallback of the missing case up to date while Redis is healthy
        if (config) deps.lastKnown.remember(name, config, parsedVersion ?? undefined);
        return {
          name,
          redis: { config, version: parsedVersion },
          memory: deps.lastKnown.recall(name),
        };
      }),
    ),
  );
  const needsMirror = (input: ConfigRepairInput) =>
    !input.redis.config || input.redis.version === null;
  if (inputs.some(needsMirror)) {
    const mirror = await deps.readMirror(inputs.filter(needsMirror).map(i => i.name));
    for (const input of inputs) input.mirror = mirror.get(input.name);
  }
  const before = new Map(inputs.map(input => [input.name, input.memory]));
  const repaired: string[] = [];
  for (const action of planConfigRepair(inputs)) {
    if (deps.isStopped?.()) break;
    const written = await guard(`restoring config ${action.name}`, () =>
      writeRepair(deps.store, action),
    );
    if (!written) continue;
    repaired.push(`${action.name} (${action.source})`);
    deps.onRestored?.(action.name, action.source);
    deps.lastKnown.remember(action.name, action.config, action.version ?? undefined);
    const had = before.get(action.name);
    if (action.writeConfig && (!had || !sameConfig(had.config, action.config))) {
      deps.onRestoredDiffers(action.name, action.config);
    }
  }
  return repaired;
}

/** ioredis marks its Cluster client with `isCluster`; a plain or Sentinel client has none. */
export function isClusterClient(client: unknown): boolean {
  return !!client && (client as { isCluster?: unknown }).isCluster === true;
}

/**
 * The config and its version key in one round trip (MGET), so the content is never
 * paired with a version written by someone else in between. Without a dedicated client
 * the two keys are read separately, which is also what Redis Cluster needs: the two
 * keys hash to different slots (CROSSSLOT). There a write landing between the two reads
 * can pair a config with a newer version; repair then only sees a version that is too
 * high, which it tolerates (it never lowers anything and rereads on the next run).
 */
export async function readConfigWithVersion(
  deps: {
    mget?: (...keys: string[]) => Promise<(string | null)[]>;
    getKey(key: string): Promise<string | null>;
  },
  configKey: string,
  versionKey: string,
): Promise<{ config: string | null; version: string | null }> {
  if (deps.mget) {
    const [config, version] = await deps.mget(configKey, versionKey);
    return { config: config ?? null, version: version ?? null };
  }
  const [config, version] = await Promise.all([
    deps.getKey(configKey),
    deps.getKey(versionKey),
  ]);
  return { config, version };
}

/**
 * A reconcile writes core's copy over the database document. A copy that was written
 * while the database could not be asked (the key was missing and defaults or a module's
 * live config were stored at version 1) must not replace a document that is newer or as
 * new: that one is adopted instead.
 */
export function decideReconcileWrite(input: {
  provisional: boolean;
  version: number;
  dbVersion: number | undefined;
}): 'write' | 'adopt-database' {
  if (!input.provisional || input.dbVersion === undefined) return 'write';
  return input.dbVersion >= input.version ? 'adopt-database' : 'write';
}

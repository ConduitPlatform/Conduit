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
  /** What this core last read from or wrote to Redis. */
  memory?: StoredConfig;
};

export type ConfigRepairAction = {
  name: string;
  source: 'database' | 'memory';
  config: string;
  version: number;
  /** Redis lacks the config: write it, only if it is still absent (SET NX). */
  writeConfig: boolean;
  /** The version key is missing, or lower than the source's: write it. */
  writeVersion: boolean;
};

/**
 * The higher version wins; the database wins a tie (it is the durable copy). A core's
 * memory is only fresher when a change was made here and not mirrored yet.
 */
export function pickRepairSource(
  mirror: StoredConfig | undefined,
  memory: StoredConfig | undefined,
): { source: 'database' | 'memory'; value: StoredConfig } | undefined {
  if (mirror && memory) {
    return memory.version > mirror.version
      ? { source: 'memory', value: memory }
      : { source: 'database', value: mirror };
  }
  if (mirror) return { source: 'database', value: mirror };
  if (memory) return { source: 'memory', value: memory };
  return undefined;
}

function sameConfig(a: string, b: string) {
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
      if (input.redis.version === null && sameConfig(redisConfig, value.config)) {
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
      writeVersion: input.redis.version === null || input.redis.version < value.version,
    });
  }
  return actions;
}

/** Last config seen per module, with the version it had; the fallback of last resort. */
export function createLastKnownConfigs() {
  const known = new Map<string, StoredConfig>();
  return {
    /** `version` omitted: a read that did not look at the version key keeps the old one. */
    remember(name: string, config: string, version?: number) {
      const previous = known.get(name);
      known.set(name, { config, version: version ?? previous?.version ?? 0 });
    },
    recall(name: string): StoredConfig | undefined {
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

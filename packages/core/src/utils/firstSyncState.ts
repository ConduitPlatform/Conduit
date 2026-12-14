import { isDeepStrictEqual } from 'node:util';
import { shouldWaitForDbSync } from './dbSyncWait.js';

/*
 * State and decisions of the first database -> Redis config sync. Kept free of gRPC
 * imports so it can be tested on its own.
 */

/**
 * Tracks which configs were seeded from module defaults before the first sync, and
 * whether that sync really ran. "Really ran" is not "waiters were released": the
 * deadline releases them while the database may still be unreachable, and defaults
 * written after that must still lose to the stored config when the sync finally runs.
 */
export function createFirstSyncState() {
  let done = false;
  const provisional = new Set<string>();
  // seeded after the first sync, when the database could not tell the version of what is
  // written: reconcile adopts a newer database document instead of overwriting it
  const unverified = new Set<string>();
  return {
    get firstSyncDone() {
      return done;
    },
    /** Called when the first sync completed. */
    completeFirstSync() {
      done = true;
    },
    /** The config was seeded from defaults; the database copy, if any, wins in the sync. */
    markProvisional(name: string) {
      if (!done) provisional.add(name);
      else unverified.add(name);
    },
    isUnverified(name: string) {
      return unverified.has(name);
    },
    /** Reconcile dealt with the write. */
    clearUnverified(name: string) {
      unverified.delete(name);
    },
    /**
     * An admin (or an override) wrote this config on purpose: neither the first sync nor
     * a reconcile may adopt the database copy over it.
     */
    markExplicit(name: string) {
      provisional.delete(name);
      unverified.delete(name);
    },
    /** The names provisional now; pass them to `settle` when the sync used them. */
    snapshot(): ReadonlySet<string> {
      return new Set(provisional);
    },
    settle(names: Iterable<string>) {
      for (const name of names) provisional.delete(name);
    },
    /**
     * Repair needs the Redis content to be settled: until the first sync ran (when a
     * database is registered to run it) the sync itself fills Redis from the database.
     * Once the wait for that sync has timed out (the database never became usable),
     * repair is allowed from what this core knows; see `repairedWithoutSync`.
     */
    repairAllowed(databaseRegistered: boolean, syncDeadlinePassed = false) {
      return done || syncDeadlinePassed || !shouldWaitForDbSync({ databaseRegistered });
    },
    /**
     * A repair before the first sync restored the config from core's memory: like
     * defaults, it must not win over the database copy when that sync finally runs.
     */
    repairedWithoutSync(name: string, source: 'database' | 'memory') {
      if (source === 'memory' && !done) provisional.add(name);
    },
  };
}

export type FirstSyncDecision = 'database' | 'redis';

/**
 * Which copy of an existing database config wins in the first sync. A config seeded
 * from module defaults before this sync (the database was not registered yet when its
 * module configured) must not win by version.
 */
export function decideFirstSyncCopy(input: {
  dbVersion: number;
  redisConfig: unknown;
  redisVersion: number;
  provisional: boolean;
}): FirstSyncDecision {
  return !input.redisConfig || input.dbVersion >= input.redisVersion || input.provisional
    ? 'database'
    : 'redis';
}

/**
 * Whether this process must adopt the database copy that replaced a provisional config
 * in Redis: whatever it configured from (defaults, e.g. a random token secret) is not
 * what is stored now. Nothing to adopt when the stored value is what it started with.
 */
export function shouldAdoptDatabaseConfig(input: {
  decision: FirstSyncDecision;
  provisional: boolean;
  previousConfig: unknown;
  databaseConfig: unknown;
}) {
  return (
    input.decision === 'database' &&
    input.provisional &&
    !isDeepStrictEqual(input.previousConfig ?? null, input.databaseConfig ?? null)
  );
}

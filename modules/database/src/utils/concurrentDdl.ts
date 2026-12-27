// Classification of errors that two database replicas provoke in each other when they
// register the same schema at the same moment, and the retry rule that goes with them.
// Pure on purpose (no driver imports): the drivers' errors are matched by shape.

type ErrorPart = { code?: unknown; errno?: unknown; message: string; name?: string };

function errorChain(error: unknown): ErrorPart[] {
  const parts: ErrorPart[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const err = current as {
      code?: unknown;
      errno?: unknown;
      message?: unknown;
      name?: string;
      original?: unknown;
      parent?: unknown;
      cause?: unknown;
    };
    parts.push({
      code: err.code,
      errno: err.errno,
      message: typeof err.message === 'string' ? err.message : '',
      name: err.name,
    });
    current = err.original ?? err.parent ?? err.cause;
  }
  return parts;
}

const matchesCode = (part: ErrorPart, codes: ReadonlySet<string>) =>
  [part.code, part.errno].some(v => v !== undefined && codes.has(String(v)));

// Mongo 11000/11001, Postgres 23505, MySQL/MariaDB 1062 (ER_DUP_ENTRY).
const UNIQUE_CODES = new Set(['11000', '11001', '23505', '1062', 'ER_DUP_ENTRY']);
// Postgres 40P01 deadlock_detected, 40001 serialization_failure; MySQL 1213 (ER_LOCK_DEADLOCK);
// MariaDB 1020 (ER_CHECKREAD), a row changed since the transaction read it.
const DEADLOCK_CODES = new Set([
  '40P01',
  '40001',
  '1213',
  'ER_LOCK_DEADLOCK',
  '1020',
  'ER_CHECKREAD',
]);
// Something a concurrent peer created first. Postgres 42P07 duplicate_table (tables and
// indexes), 42710 duplicate_object (types, constraints), 42701 duplicate_column,
// 42P06 duplicate_schema; MySQL 1050 table exists, 1060 duplicate column, 1061 duplicate
// key name, 1068 multiple primary key, 1826 duplicate foreign key name.
const ALREADY_EXISTS_CODES = new Set([
  '42P07',
  '42710',
  '42701',
  '42P06',
  '1050',
  '1060',
  '1061',
  '1068',
  '1826',
  'ER_TABLE_EXISTS_ERROR',
  'ER_DUP_FIELDNAME',
  'ER_DUP_KEYNAME',
  'ER_MULTIPLE_PRI_KEY',
  'ER_FK_DUP_NAME',
]);
// `CREATE TABLE IF NOT EXISTS` is not atomic in Postgres: two sessions that both pass the
// existence check collide on the catalog's own unique indexes.
const PG_CATALOG_UNIQUE = /unique constraint "pg_(type|class|constraint|attribute)_/i;

export function isUniqueViolationError(error: unknown): boolean {
  return errorChain(error).some(
    part =>
      part.name === 'SequelizeUniqueConstraintError' || matchesCode(part, UNIQUE_CODES),
  );
}

export function isDeadlockError(error: unknown): boolean {
  return errorChain(error).some(part => matchesCode(part, DEADLOCK_CODES));
}

/**
 * True when a table/column/index/constraint DDL failed only because a concurrent peer
 * did the same work first (or the two statements deadlocked). Re-running the whole,
 * idempotent sync then finds the finished work and does nothing.
 */
export function isConcurrentDdlError(error: unknown): boolean {
  if (isDeadlockError(error)) return true;
  return errorChain(error).some(
    part =>
      matchesCode(part, ALREADY_EXISTS_CODES) || PG_CATALOG_UNIQUE.test(part.message),
  );
}

export interface RetryOptions {
  /** Total attempts, first one included. */
  attempts?: number;
  isRetryable?: (error: unknown) => boolean;
  sleep: (ms: number) => Promise<void>;
  random?: () => number;
  onRetry?: (error: unknown, attempt: number) => void;
}

/** Jittered, so that two replicas that collided do not collide again in lockstep. */
export function concurrentDdlRetryDelayMs(attempt: number, random: () => number): number {
  return Math.round(50 * attempt + random() * 200);
}

/** Runs `task`; on a retryable error, waits briefly and runs it again, a bounded number of times. */
export async function retryOnConcurrentDdl<T>(
  task: () => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  const attempts = options.attempts ?? 3;
  const isRetryable = options.isRetryable ?? isConcurrentDdlError;
  const random = options.random ?? Math.random;
  for (let attempt = 1; ; attempt++) {
    try {
      return await task();
    } catch (error) {
      if (attempt >= attempts || !isRetryable(error)) throw error;
      options.onRetry?.(error, attempt);
      await options.sleep(concurrentDdlRetryDelayMs(attempt, random));
    }
  }
}

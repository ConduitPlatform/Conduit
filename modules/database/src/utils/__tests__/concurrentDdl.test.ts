import { describe, expect, it } from '@jest/globals';
import {
  concurrentDdlRetryDelayMs,
  isConcurrentDdlError,
  isDeadlockError,
  isUniqueViolationError,
  retryOnConcurrentDdl,
} from '../concurrentDdl.js';

// Driver errors as Sequelize wraps them: the driver's error is on `.original`/`.parent`.
const wrapped = (name: string, original: Record<string, unknown>, message = 'x') =>
  Object.assign(new Error(message), { name, original, parent: original });
const pg = (code: string, message: string) => Object.assign(new Error(message), { code });
const mysql = (code: string, errno: number) =>
  Object.assign(new Error(code), { code, errno });
const mongo = (code: number) =>
  Object.assign(new Error(`E${code} duplicate key error`), {
    code,
    name: 'MongoServerError',
  });

describe('isUniqueViolationError', () => {
  it('recognises each driver', () => {
    expect(isUniqueViolationError(mongo(11000))).toBe(true);
    expect(isUniqueViolationError(mongo(11001))).toBe(true);
    expect(
      isUniqueViolationError(
        wrapped('SequelizeUniqueConstraintError', pg('23505', 'duplicate key value')),
      ),
    ).toBe(true);
    expect(isUniqueViolationError(pg('23505', 'duplicate key value'))).toBe(true);
    expect(
      isUniqueViolationError(
        wrapped('SequelizeUniqueConstraintError', mysql('ER_DUP_ENTRY', 1062)),
      ),
    ).toBe(true);
  });
  it('does not match other failures', () => {
    expect(isUniqueViolationError(new Error('boom'))).toBe(false);
    expect(isUniqueViolationError(pg('42P07', 'relation "t" already exists'))).toBe(
      false,
    );
    expect(isUniqueViolationError(mongo(85))).toBe(false);
    expect(isUniqueViolationError(undefined)).toBe(false);
    expect(isUniqueViolationError('11000')).toBe(false);
  });
  it('survives a cyclic cause chain', () => {
    const a: any = new Error('a');
    a.cause = a;
    expect(isUniqueViolationError(a)).toBe(false);
  });
});

describe('isDeadlockError', () => {
  it('matches Postgres and MySQL deadlocks', () => {
    expect(
      isDeadlockError(
        wrapped('SequelizeDatabaseError', pg('40P01', 'deadlock detected')),
      ),
    ).toBe(true);
    expect(
      isDeadlockError(
        wrapped('SequelizeDatabaseError', pg('40001', 'could not serialize')),
      ),
    ).toBe(true);
    expect(
      isDeadlockError(wrapped('SequelizeDatabaseError', mysql('ER_LOCK_DEADLOCK', 1213))),
    ).toBe(true);
    expect(
      isDeadlockError(wrapped('SequelizeDatabaseError', mysql('ER_CHECKREAD', 1020))),
    ).toBe(true);
  });
  it('does not match lock timeouts or unrelated errors', () => {
    expect(isDeadlockError(mysql('ER_LOCK_WAIT_TIMEOUT', 1205))).toBe(false);
    expect(isDeadlockError(pg('42P07', 'exists'))).toBe(false);
  });
});

describe('isConcurrentDdlError', () => {
  it.each([
    [
      'postgres duplicate_table (table/index)',
      pg('42P07', 'relation "t" already exists'),
    ],
    ['postgres duplicate_object (type)', pg('42710', 'type "t" already exists')],
    [
      'postgres duplicate_column',
      pg('42701', 'column "c" of relation "t" already exists'),
    ],
    ['postgres deadlock', pg('40P01', 'deadlock detected')],
    [
      'postgres catalog unique violation from CREATE TABLE IF NOT EXISTS',
      wrapped(
        'SequelizeUniqueConstraintError',
        pg(
          '23505',
          'duplicate key value violates unique constraint "pg_type_typname_nsp_index"',
        ),
      ),
    ],
    [
      'postgres pg_class catalog unique violation',
      pg(
        '23505',
        'duplicate key value violates unique constraint "pg_class_relname_nsp_index"',
      ),
    ],
    ['mysql table exists', mysql('ER_TABLE_EXISTS_ERROR', 1050)],
    ['mysql duplicate column', mysql('ER_DUP_FIELDNAME', 1060)],
    ['mysql duplicate key name', mysql('ER_DUP_KEYNAME', 1061)],
    ['mysql multiple primary key', mysql('ER_MULTIPLE_PRI_KEY', 1068)],
    ['mysql duplicate fk name (errno only)', { errno: 1826, message: 'dup fk' }],
    ['mysql deadlock', mysql('ER_LOCK_DEADLOCK', 1213)],
  ])('retries %s, also when wrapped', (_name, error) => {
    expect(isConcurrentDdlError(error)).toBe(true);
    expect(isConcurrentDdlError(wrapped('SequelizeDatabaseError', error as any))).toBe(
      true,
    );
  });

  it.each([
    [
      'a user table unique violation',
      pg('23505', 'duplicate key value violates unique constraint "users_email_key"'),
    ],
    ['mysql duplicate entry', mysql('ER_DUP_ENTRY', 1062)],
    ['mongo duplicate key', mongo(11000)],
    ['syntax error', pg('42601', 'syntax error')],
    ['permission denied', pg('42501', 'permission denied')],
    ['connection error', new Error('connect ECONNREFUSED')],
    ['non-error', null],
  ])('does not retry %s', (_name, error) => {
    expect(isConcurrentDdlError(error)).toBe(false);
  });
});

describe('retryOnConcurrentDdl', () => {
  const noSleep = () => Promise.resolve();

  it('returns the first success without retrying', async () => {
    let calls = 0;
    const result = await retryOnConcurrentDdl(async () => ++calls, { sleep: noSleep });
    expect(result).toBe(1);
  });

  it('retries a concurrent-DDL error and returns the later success', async () => {
    let calls = 0;
    const slept: number[] = [];
    const retried: number[] = [];
    const result = await retryOnConcurrentDdl(
      async () => {
        if (++calls < 3) throw pg('42P07', 'relation "t" already exists');
        return 'ok';
      },
      {
        sleep: async ms => void slept.push(ms),
        random: () => 0,
        onRetry: (_e, attempt) => retried.push(attempt),
      },
    );
    expect(result).toBe('ok');
    expect(calls).toBe(3);
    expect(retried).toEqual([1, 2]);
    expect(slept).toEqual([50, 100]);
  });

  it('gives up after the attempt budget with the last error', async () => {
    let calls = 0;
    const error = pg('40P01', 'deadlock detected');
    await expect(
      retryOnConcurrentDdl(
        async () => {
          calls++;
          throw error;
        },
        { sleep: noSleep, attempts: 3 },
      ),
    ).rejects.toBe(error);
    expect(calls).toBe(3);
  });

  it('does not retry other errors, and never sleeps for them', async () => {
    let calls = 0;
    let slept = 0;
    await expect(
      retryOnConcurrentDdl(
        async () => {
          calls++;
          throw pg('42501', 'permission denied');
        },
        { sleep: async () => void slept++ },
      ),
    ).rejects.toThrow('permission denied');
    expect(calls).toBe(1);
    expect(slept).toBe(0);
  });

  it('honours a custom classifier (deadlock only)', async () => {
    let calls = 0;
    await expect(
      retryOnConcurrentDdl(
        async () => {
          calls++;
          throw pg('42P07', 'index "i" already exists');
        },
        { sleep: noSleep, isRetryable: isDeadlockError },
      ),
    ).rejects.toThrow('already exists');
    expect(calls).toBe(1);
  });
});

describe('concurrentDdlRetryDelayMs', () => {
  it('grows with the attempt and is jittered within bounds', () => {
    expect(concurrentDdlRetryDelayMs(1, () => 0)).toBe(50);
    expect(concurrentDdlRetryDelayMs(1, () => 0.999)).toBeLessThanOrEqual(250);
    expect(concurrentDdlRetryDelayMs(2, () => 0)).toBe(100);
  });
});

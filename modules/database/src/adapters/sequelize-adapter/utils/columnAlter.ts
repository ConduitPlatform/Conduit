/**
 * Column changes that `migrateSchema` applies by itself because an older version still
 * running during a rolling update cannot be hurt by them: dropping NOT NULL, and widening
 * a string column (VARCHAR(n) -> VARCHAR(m > n), VARCHAR -> TEXT). Everything else can
 * break the older version and is never applied. Only decides and renders SQL.
 */

export type SqlDialect = 'postgres' | 'mysql' | 'mariadb';

export interface NullableState {
  allowNull: boolean;
  primaryKey?: boolean;
}

export interface Relaxation {
  column: string;
  /** `removed`: the model no longer has the column; `relaxed`: the model allows NULL now. */
  reason: 'removed' | 'relaxed';
}

/**
 * Live NOT NULL columns that the model no longer requires. `model` must be built from
 * the Sequelize attributes (by column name), so implicit columns (relation ids,
 * timestamps, junction keys) are not mistaken for removed ones.
 */
export function selectRelaxations(
  live: Record<string, NullableState>,
  model: Record<string, NullableState>,
): Relaxation[] {
  const result: Relaxation[] = [];
  for (const [column, actual] of Object.entries(live)) {
    if (actual.allowNull || actual.primaryKey) continue;
    const wanted = model[column];
    if (!wanted) result.push({ column, reason: 'removed' });
    else if (wanted.allowNull && !wanted.primaryKey) {
      result.push({ column, reason: 'relaxed' });
    }
  }
  return result;
}

export type StringType = { kind: 'varchar'; length: number } | { kind: 'text' };

/** `VARCHAR(255)` / `CHARACTER VARYING(255)` / `TEXT`; anything else is undefined. */
export function parseStringType(type: string | undefined): StringType | undefined {
  if (!type) return undefined;
  const normalized = type.trim().toLowerCase();
  if (normalized === 'text') return { kind: 'text' };
  const match = /^(?:character varying|varchar)\s*\(\s*(\d+)\s*\)$/.exec(normalized);
  return match ? { kind: 'varchar', length: Number(match[1]) } : undefined;
}

/**
 * The strictly widening string change from the live type to the model type, if any:
 * VARCHAR(n) -> VARCHAR(m) with m > n, or VARCHAR(n) -> TEXT.
 */
export function selectWidening(
  liveType: string | undefined,
  modelType: string | undefined,
): StringType | undefined {
  const from = parseStringType(liveType);
  const to = parseStringType(modelType);
  if (!from || !to || from.kind !== 'varchar') return undefined;
  if (to.kind === 'text') return to;
  return to.length > from.length ? to : undefined;
}

export const renderStringType = (type: StringType) =>
  type.kind === 'text' ? 'TEXT' : `VARCHAR(${type.length})`;

export interface MysqlColumnInfo {
  columnType: string;
  characterSet: string | null;
  collation: string | null;
  /** information_schema COLUMN_DEFAULT: MySQL gives the raw value, MariaDB an SQL literal. */
  defaultValue: string | null;
  extra: string;
  comment: string;
  nullable: boolean;
}

export interface MysqlModify {
  /** New nullability; omitted keeps the current one. */
  nullable?: boolean;
  type?: StringType;
}

export type MysqlModifyResult = { sql: string } | { skip: string };

const quote = (identifier: string) => `\`${identifier.replace(/`/g, '``')}\``;

/**
 * `MODIFY COLUMN` that restates the whole current definition (MySQL/MariaDB replace
 * it, they do not patch it) and changes only what `change` asks for. Returns a skip
 * reason for columns that cannot be rebuilt faithfully.
 */
export function buildMysqlModify(
  dialect: 'mysql' | 'mariadb',
  quotedTable: string,
  column: string,
  info: MysqlColumnInfo,
  change: MysqlModify,
  escape: (value: string) => string,
): MysqlModifyResult {
  const extra = info.extra ?? '';
  const nullable = change.nullable ?? info.nullable;
  const hasDefault =
    info.defaultValue !== null &&
    !(dialect === 'mariadb' && info.defaultValue === 'NULL');
  const skip = mysqlModifySkipReason(dialect, extra, change, nullable, hasDefault);
  if (skip) return { skip };
  const type = change.type ? renderStringType(change.type) : info.columnType;
  let sql = `ALTER TABLE ${quotedTable} MODIFY COLUMN ${quote(column)} ${type}`;
  sql += mysqlCharsetClause(info);
  sql += nullable ? ' NULL' : ' NOT NULL';
  if (hasDefault) sql += mysqlDefaultClause(dialect, info, escape);
  sql += mysqlExtraClauses(extra);
  if (info.comment) sql += ` COMMENT ${escape(info.comment)}`;
  return { sql };
}

/** Why a column cannot be rebuilt faithfully with `change`, or undefined when it can. */
function mysqlModifySkipReason(
  dialect: 'mysql' | 'mariadb',
  extra: string,
  change: MysqlModify,
  nullable: boolean,
  hasDefault: boolean,
): string | undefined {
  const generatedDefault = /default_generated/i.test(extra);
  if (/generated/i.test(extra) && !generatedDefault) return 'generated column';
  if (/auto_increment/i.test(extra) && nullable) {
    return 'AUTO_INCREMENT columns cannot be nullable';
  }
  if (
    change.type?.kind === 'text' &&
    hasDefault &&
    !generatedDefault &&
    dialect === 'mysql'
  ) {
    return 'TEXT columns cannot have a literal default';
  }
  return undefined;
}

function mysqlCharsetClause(info: MysqlColumnInfo): string {
  if (!info.characterSet || !/char|text|enum|set/i.test(info.columnType)) return '';
  const collation = info.collation ? ` COLLATE ${info.collation}` : '';
  return ` CHARACTER SET ${info.characterSet}${collation}`;
}

/** The DEFAULT clause of a column that has a default. */
function mysqlDefaultClause(
  dialect: 'mysql' | 'mariadb',
  info: MysqlColumnInfo,
  escape: (value: string) => string,
): string {
  const value = info.defaultValue as string;
  if (dialect === 'mariadb') return ` DEFAULT ${value}`;
  if (!/default_generated/i.test(info.extra ?? '')) return ` DEFAULT ${escape(value)}`;
  return /^current_timestamp/i.test(value) ? ` DEFAULT ${value}` : ` DEFAULT (${value})`;
}

/** AUTO_INCREMENT, ON UPDATE and INVISIBLE, as the column's EXTRA states them. */
function mysqlExtraClauses(extra: string): string {
  let sql = '';
  if (/auto_increment/i.test(extra)) sql += ' AUTO_INCREMENT';
  const onUpdate = /on update (\S+)/i.exec(extra);
  if (onUpdate) sql += ` ON UPDATE ${onUpdate[1]}`;
  if (/\binvisible\b/i.test(extra)) sql += ' INVISIBLE';
  return sql;
}

export function buildPostgresAlter(
  quotedTable: string,
  quotedColumn: string,
  change: { dropNotNull: true } | { type: StringType },
): string {
  const prefix = `ALTER TABLE ${quotedTable} ALTER COLUMN ${quotedColumn}`;
  return 'dropNotNull' in change
    ? `${prefix} DROP NOT NULL`
    : `${prefix} TYPE ${renderStringType(change.type)}`;
}

export type UniqueAddFailure = 'exists' | 'duplicates' | 'other';

/**
 * Why adding a unique constraint failed. `exists` is a replica that was faster (nothing
 * to report); `duplicates` is a data problem an operator has to fix.
 */
export function classifyUniqueAddError(error: unknown): UniqueAddFailure {
  const e = error as any;
  const codes = [e?.parent?.code, e?.original?.code, e?.code].map(String);
  const errnos = [e?.parent?.errno, e?.original?.errno, e?.errno].map(Number);
  if (
    codes.some(c => c === '42P07' || c === '42710' || c === 'ER_DUP_KEYNAME') ||
    errnos.includes(1061)
  ) {
    return 'exists';
  }
  if (
    e?.name === 'SequelizeUniqueConstraintError' ||
    codes.some(c => c === '23505' || c === 'ER_DUP_ENTRY') ||
    errnos.includes(1062)
  ) {
    return 'duplicates';
  }
  return 'other';
}

import { createHash } from 'node:crypto';

/**
 * Older versions synced every module schema with `sync({ alter: true })`, which adds
 * another UNIQUE constraint (`<table>_<col>_key1`, `_key2`, ... on Postgres,
 * `<col>_2`, `<col>_3`, ... on MySQL/MariaDB) for every unique column on every start.
 * This decides which of those are redundant; it knows nothing about the database.
 */

export type DedupeDialect = 'postgres' | 'mysql' | 'mariadb';

export interface UniqueIndexInfo {
  table: string;
  name: string;
  /** Indexed columns, in index order. Only plain column indexes are reported. */
  columns: string[];
  primary: boolean;
  /** Postgres: a UNIQUE constraint (dropped with DROP CONSTRAINT) rather than a bare index. */
  isConstraint: boolean;
  /** Postgres: a foreign key depends on this exact index. */
  backsForeignKey: boolean;
  /**
   * Everything about the index other than its name (collation, operator class, options,
   * NULLS NOT DISTINCT, deferrability, predicate, visibility...). Two indexes are only
   * duplicates when this is identical, see `postgresIndexDefinition` and
   * `mysqlIndexDefinition`.
   */
  definition: string;
}

export interface RedundantUnique {
  table: string;
  name: string;
  isConstraint: boolean;
  /** The index that keeps the column set unique. */
  keptName: string;
}

/** Postgres truncates identifiers at 63 bytes. */
const PG_IDENTIFIER_LIMIT = 63;

/**
 * Name of the unique constraint Conduit adds for a unique column. Deterministic, and
 * shortened (prefix + hash) where the plain name would exceed the Postgres limit,
 * because Postgres would otherwise truncate it and different columns could collide.
 */
export function generatedUniqueName(
  dialect: DedupeDialect,
  table: string,
  column: string,
): string {
  if (dialect !== 'postgres') return column;
  const full = `${table}_${column}_key`;
  if (full.length <= PG_IDENTIFIER_LIMIT) return full;
  const hash = createHash('sha1').update(full).digest('hex').slice(0, 8);
  return `${full.slice(0, PG_IDENTIFIER_LIMIT - 9)}_${hash}`;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Whether an index name is one an older version generated for this single column:
 * Postgres `<table>_<col>_key[N]`, MySQL/MariaDB `<col>[_N]`. Hand-made or declared
 * indexes never match, so they are never dropped.
 */
export function isGeneratedUniqueName(
  dialect: DedupeDialect,
  table: string,
  columns: string[],
  name: string,
): boolean {
  if (columns.length !== 1) return false;
  const column = columns[0];
  if (dialect === 'postgres') {
    return new RegExp(`^${escapeRegExp(`${table}_${column}_key`)}\\d*$`).test(name);
  }
  return new RegExp(`^${escapeRegExp(column)}(_\\d+)?$`).test(name);
}

/** `pg_get_indexdef` with the index name blanked, plus the constraint's deferral flags. */
export function postgresIndexDefinition(
  indexDef: string,
  deferrable: boolean | null,
  deferred: boolean | null,
): string {
  const normalized = indexDef.replace(
    /^(CREATE (?:UNIQUE )?INDEX )(?:"(?:[^"]|"")+"|\S+)( ON )/,
    '$1<name>$2',
  );
  return `${normalized} /* deferrable=${!!deferrable} deferred=${!!deferred} */`;
}

/** One `information_schema.STATISTICS` row (the columns that matter for equality). */
export interface MysqlStatisticsRow {
  columnName: string | null;
  collation: string | null;
  subPart: number | string | null;
  indexType: string | null;
  /** MySQL 8 `IS_VISIBLE`. */
  visible?: string | null;
  /** MariaDB `IGNORED`. */
  ignored?: string | null;
}

/** Rows of one index, in column order. */
export function mysqlIndexDefinition(rows: MysqlStatisticsRow[]): string {
  const columns = rows
    .map(r => `${r.columnName}(${r.subPart ?? ''}):${r.collation ?? ''}`)
    .join(',');
  const first = rows[0];
  return `${first?.indexType ?? ''} [${columns}] visible=${first?.visible ?? ''} ignored=${first?.ignored ?? ''}`;
}

/**
 * Drops only what older versions generated, and only true duplicates. Per table, ordered
 * column list and identical definition it keeps one index and returns the other
 * generated ones. Never returned: a primary key, an index a foreign key depends on, a
 * declared (protected) index, or any index whose name is not an auto-generated one for
 * that column; those stay, and a group with such an index keeps it instead of a generated
 * copy. Among generated copies the kept one is the un-suffixed name, then the lowest
 * suffix. Column order is part of the key: a differently ordered composite index serves
 * different lookups.
 */
export function selectRedundantUniques(
  indexes: UniqueIndexInfo[],
  protectedNames: ReadonlySet<string> = new Set(),
  dialect: DedupeDialect = 'postgres',
): RedundantUnique[] {
  const groups = new Map<string, UniqueIndexInfo[]>();
  for (const index of indexes) {
    if (index.columns.length === 0) continue;
    const key = JSON.stringify([index.table, index.columns, index.definition]);
    const group = groups.get(key);
    if (group) group.push(index);
    else groups.set(key, [index]);
  }

  const suffix = (name: string) => Number(/(\d+)$/.exec(name)?.[1] ?? -1);
  const redundant: RedundantUnique[] = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // Hand-made indexes do not take part at all: they are neither dropped nor used as
    // the reason to drop a generated one.
    const mustKeep = (i: UniqueIndexInfo) => i.primary || i.backsForeignKey;
    const generated = (i: UniqueIndexInfo) =>
      isGeneratedUniqueName(dialect, i.table, i.columns, i.name);
    const kept = group.filter(mustKeep);
    // The generated names only grow (`_key` -> `_key1` -> `_key2`), so the shortest and
    // then the lowest suffix is the oldest.
    const candidates = group
      .filter(i => !mustKeep(i) && !protectedNames.has(i.name) && generated(i))
      .sort(
        (a, b) =>
          a.name.length - b.name.length ||
          suffix(a.name) - suffix(b.name) ||
          (a.name < b.name ? -1 : 1),
      );
    if (candidates.length === 0) continue;
    if (kept.length === 0) kept.push(candidates.shift()!);
    const keeper =
      kept.find(i => i.primary) ?? kept.find(i => i.backsForeignKey) ?? kept[0];
    for (const index of candidates) {
      redundant.push({
        table: index.table,
        name: index.name,
        isConstraint: index.isConstraint,
        keptName: keeper.name,
      });
    }
  }
  return redundant.sort(
    (a, b) =>
      (a.table < b.table ? -1 : a.table > b.table ? 1 : 0) || (a.name < b.name ? -1 : 1),
  );
}

const quote = (dialect: 'postgres' | 'mysql' | 'mariadb', identifier: string) =>
  dialect === 'postgres'
    ? `"${identifier.replace(/"/g, '""')}"`
    : `\`${identifier.replace(/`/g, '``')}\``;

export function dropRedundantUniqueSql(
  dialect: 'postgres' | 'mysql' | 'mariadb',
  redundant: RedundantUnique,
  schema?: string,
): string {
  const table =
    dialect === 'postgres' && schema
      ? `${quote(dialect, schema)}.${quote(dialect, redundant.table)}`
      : quote(dialect, redundant.table);
  if (dialect === 'postgres') {
    return redundant.isConstraint
      ? `ALTER TABLE ${table} DROP CONSTRAINT ${quote(dialect, redundant.name)}`
      : `DROP INDEX ${schema ? quote(dialect, schema) + '.' : ''}${quote(dialect, redundant.name)}`;
  }
  return `ALTER TABLE ${table} DROP INDEX ${quote(dialect, redundant.name)}`;
}

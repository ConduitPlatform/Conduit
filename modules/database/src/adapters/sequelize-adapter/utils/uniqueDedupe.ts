/**
 * Older versions synced every module schema with `sync({ alter: true })`, which adds
 * another UNIQUE constraint (`<table>_<col>_key1`, `_key2`, ... on Postgres,
 * `<col>_2`, `<col>_3`, ... on MySQL/MariaDB) for every unique column on every start.
 * This decides which of those are redundant; it knows nothing about the database.
 */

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
}

export interface RedundantUnique {
  table: string;
  name: string;
  isConstraint: boolean;
  /** The index that keeps the column set unique. */
  keptName: string;
}

/**
 * Per table and ordered column list, keeps one unique index and returns the others.
 * Never returns a primary key, an index a foreign key depends on, or a protected
 * (explicitly declared) name; those always stay and count as the kept index, so the
 * last unique on a column set can never be returned. Column order is part of the
 * key: a differently ordered composite index serves different lookups.
 */
export function selectRedundantUniques(
  indexes: UniqueIndexInfo[],
  protectedNames: ReadonlySet<string> = new Set(),
): RedundantUnique[] {
  const groups = new Map<string, UniqueIndexInfo[]>();
  for (const index of indexes) {
    if (index.columns.length === 0) continue;
    const key = JSON.stringify([index.table, index.columns]);
    const group = groups.get(key);
    if (group) group.push(index);
    else groups.set(key, [index]);
  }

  const redundant: RedundantUnique[] = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const mustKeep = (i: UniqueIndexInfo) =>
      i.primary || i.backsForeignKey || protectedNames.has(i.name);
    const kept = group.filter(mustKeep);
    // The generated names only grow (`_key` -> `_key1`), so the shortest is the original.
    const byOriginalFirst = [...group]
      .filter(i => !mustKeep(i))
      .sort((a, b) => a.name.length - b.name.length || (a.name < b.name ? -1 : 1));
    if (kept.length === 0) kept.push(byOriginalFirst.shift()!);
    const keeper = kept.find(i => i.primary) ?? kept[0];
    for (const index of byOriginalFirst) {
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

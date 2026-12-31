/**
 * The additive sync (`sync({ alter: { drop: false } })`) adds missing columns but
 * leaves existing ones as they are. These helpers find the ones whose definition no
 * longer matches the model, so operators can be told. They only compare what can be
 * compared safely across dialects: anything unrecognised is not reported.
 */

export interface LiveColumn {
  /** `describeTable` type, e.g. `CHARACTER VARYING(255)`, `INT(11)`. */
  type: string;
  allowNull: boolean;
  primaryKey?: boolean;
}

export interface ModelColumn {
  /** `attribute.type.toSql()`, e.g. `VARCHAR(255)`. Undefined when it cannot be rendered. */
  sqlType?: string;
  allowNull: boolean;
  primaryKey?: boolean;
}

export interface ColumnDrift {
  column: string;
  kind: 'type' | 'nullability' | 'extra';
  database: string;
  model: string;
}

const FAMILIES: [RegExp, string][] = [
  [/^(character varying|varchar|char|character|string|nvarchar|bpchar)$/, 'string'],
  [/^(text|tinytext|mediumtext|longtext)$/, 'text'],
  [/^(int|integer|int4|mediumint|serial)$/, 'integer'],
  [/^(bigint|int8|bigserial)$/, 'bigint'],
  [/^(smallint|int2)$/, 'smallint'],
  [/^(boolean|bool|tinyint)$/, 'boolean'],
  [/^(float|double|double precision|real|float4|float8)$/, 'float'],
  [/^(decimal|numeric)$/, 'decimal'],
  [
    /^(timestamp with time zone|timestamptz|timestamp|datetime|timestamp without time zone)$/,
    'datetime',
  ],
  [/^date$/, 'date'],
  [/^(json|jsonb)$/, 'json'],
  [/^uuid$/, 'uuid'],
];

/** Coarse type family, or undefined for anything not safely comparable. */
export function sqlTypeFamily(type: string | undefined): string | undefined {
  if (!type) return undefined;
  const base = type
    .toLowerCase()
    .replace(/\(.*?\)/g, '')
    .replace(/\b(unsigned|zerofill|binary|auto_increment)\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (base.endsWith('[]') || base.startsWith('array')) return undefined;
  return FAMILIES.find(([re]) => re.test(base))?.[1];
}

/** As sqlTypeFamily, also for lists. A longer string holds what a shorter one does. */
export function columnKind(type: string | undefined): string | undefined {
  const list = type?.endsWith('[]');
  const family = sqlTypeFamily(list ? type!.slice(0, -2) : type);
  if (!family) return undefined;
  return `${family === 'text' ? 'string' : family}${list ? '[]' : ''}`;
}

export function detectColumnDrift(
  live: Record<string, LiveColumn>,
  model: Record<string, ModelColumn>,
): ColumnDrift[] {
  const drift: ColumnDrift[] = [];
  for (const [column, wanted] of Object.entries(model)) {
    const actual = live[column];
    if (!actual) continue; // missing columns are added by the sync
    const actualFamily = sqlTypeFamily(actual.type);
    const wantedFamily = sqlTypeFamily(wanted.sqlType);
    // MariaDB has no JSON type of its own: JSON is an alias for LONGTEXT there (and
    // `describeTable` reports it that way); MySQL reports real JSON.
    const jsonAsText = wantedFamily === 'json' && /^longtext\b/i.test(actual.type.trim());
    if (actualFamily && wantedFamily && actualFamily !== wantedFamily && !jsonAsText) {
      drift.push({
        column,
        kind: 'type',
        database: actual.type,
        model: wanted.sqlType!,
      });
    }
    if (
      !actual.primaryKey &&
      !wanted.primaryKey &&
      actual.allowNull !== wanted.allowNull
    ) {
      drift.push({
        column,
        kind: 'nullability',
        database: actual.allowNull ? 'NULL' : 'NOT NULL',
        model: wanted.allowNull ? 'NULL' : 'NOT NULL',
      });
    }
  }
  for (const [column, actual] of Object.entries(live)) {
    if (model[column]) continue;
    drift.push({
      column,
      kind: 'extra',
      database: actual.type,
      model: 'not in the schema',
    });
  }
  return drift;
}

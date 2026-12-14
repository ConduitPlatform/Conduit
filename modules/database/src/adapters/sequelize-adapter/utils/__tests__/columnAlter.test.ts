import {
  buildMysqlModify,
  buildPostgresAlter,
  classifyUniqueAddError,
  MysqlColumnInfo,
  parseStringType,
  selectRelaxations,
  selectWidening,
} from '../columnAlter.js';

describe('selectRelaxations', () => {
  it('relaxes NOT NULL columns that were removed or are no longer required', () => {
    expect(
      selectRelaxations(
        {
          id: { allowNull: false, primaryKey: true },
          legacy: { allowNull: false },
          token: { allowNull: false },
          email: { allowNull: false },
          bio: { allowNull: true },
        },
        {
          id: { allowNull: false, primaryKey: true },
          token: { allowNull: true },
          email: { allowNull: false },
          bio: { allowNull: true },
        },
      ),
    ).toEqual([
      { column: 'legacy', reason: 'removed' },
      { column: 'token', reason: 'relaxed' },
    ]);
  });

  it('never touches primary keys, even ones missing from the model', () => {
    expect(
      selectRelaxations(
        {
          a: { allowNull: false, primaryKey: true },
          b: { allowNull: false, primaryKey: true },
        },
        { a: { allowNull: true } },
      ),
    ).toEqual([]);
  });

  it('never tightens: nullable live columns stay, and required model columns are left', () => {
    expect(
      selectRelaxations(
        { a: { allowNull: true }, gone: { allowNull: true }, b: { allowNull: false } },
        { a: { allowNull: false }, b: { allowNull: false } },
      ),
    ).toEqual([]);
  });

  it('leaves columns the model manages implicitly alone', () => {
    // relation ids and timestamps are model attributes, so they are present in `model`
    expect(
      selectRelaxations(
        { userId: { allowNull: false }, createdAt: { allowNull: false } },
        { userId: { allowNull: false }, createdAt: { allowNull: false } },
      ),
    ).toEqual([]);
  });
});

describe('string widening', () => {
  it('parses dialect spellings', () => {
    expect(parseStringType('CHARACTER VARYING(255)')).toEqual({
      kind: 'varchar',
      length: 255,
    });
    expect(parseStringType('VARCHAR(10)')).toEqual({ kind: 'varchar', length: 10 });
    expect(parseStringType('text')).toEqual({ kind: 'text' });
    expect(parseStringType('VARCHAR(255) BINARY')).toBeUndefined();
    expect(parseStringType('CHARACTER VARYING')).toBeUndefined();
    expect(parseStringType('LONGTEXT')).toBeUndefined();
  });

  it('only widens', () => {
    expect(selectWidening('VARCHAR(50)', 'VARCHAR(255)')).toEqual({
      kind: 'varchar',
      length: 255,
    });
    expect(selectWidening('CHARACTER VARYING(50)', 'TEXT')).toEqual({ kind: 'text' });
    expect(selectWidening('VARCHAR(255)', 'VARCHAR(255)')).toBeUndefined();
    expect(selectWidening('VARCHAR(255)', 'VARCHAR(50)')).toBeUndefined();
    expect(selectWidening('TEXT', 'VARCHAR(255)')).toBeUndefined();
    expect(selectWidening('TEXT', 'TEXT')).toBeUndefined();
    expect(selectWidening('INTEGER', 'VARCHAR(255)')).toBeUndefined();
    expect(selectWidening('VARCHAR(255)', 'INTEGER')).toBeUndefined();
    expect(selectWidening('VARCHAR(255)', undefined)).toBeUndefined();
  });
});

describe('SQL builders', () => {
  const info: MysqlColumnInfo = {
    columnType: 'varchar(100)',
    characterSet: 'utf8mb4',
    collation: 'utf8mb4_0900_ai_ci',
    defaultValue: 'x',
    extra: '',
    comment: "it's",
    nullable: false,
  };
  const escape = (v: string) => `'${v.replace(/'/g, "''")}'`;

  it('renders Postgres statements', () => {
    expect(buildPostgresAlter('"t"', '"c"', { dropNotNull: true })).toBe(
      'ALTER TABLE "t" ALTER COLUMN "c" DROP NOT NULL',
    );
    expect(
      buildPostgresAlter('"t"', '"c"', { type: { kind: 'varchar', length: 300 } }),
    ).toBe('ALTER TABLE "t" ALTER COLUMN "c" TYPE VARCHAR(300)');
  });

  it('restates the MySQL definition and changes only nullability', () => {
    expect(
      buildMysqlModify('mysql', '`t`', 'c', info, { nullable: true }, escape),
    ).toEqual({
      sql: "ALTER TABLE `t` MODIFY COLUMN `c` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NULL DEFAULT 'x' COMMENT 'it''s'",
    });
  });

  it('keeps nullability when widening and uses MariaDB literals as they are', () => {
    expect(
      buildMysqlModify(
        'mariadb',
        '`t`',
        'c',
        { ...info, defaultValue: "'x'" },
        { type: { kind: 'varchar', length: 200 } },
        escape,
      ),
    ).toEqual({
      sql: "ALTER TABLE `t` MODIFY COLUMN `c` VARCHAR(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'x' COMMENT 'it''s'",
    });
    const noDefault = buildMysqlModify(
      'mariadb',
      '`t`',
      'c',
      { ...info, defaultValue: 'NULL', nullable: true, comment: '' },
      { type: { kind: 'text' } },
      escape,
    );
    expect(noDefault).toEqual({
      sql: 'ALTER TABLE `t` MODIFY COLUMN `c` TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NULL',
    });
  });

  it('keeps ON UPDATE, generated defaults, and refuses what it cannot rebuild', () => {
    const ts: MysqlColumnInfo = {
      columnType: 'timestamp',
      characterSet: null,
      collation: null,
      defaultValue: 'CURRENT_TIMESTAMP',
      extra: 'DEFAULT_GENERATED on update CURRENT_TIMESTAMP',
      comment: '',
      nullable: false,
    };
    expect(buildMysqlModify('mysql', '`t`', 'c', ts, { nullable: true }, escape)).toEqual(
      {
        sql: 'ALTER TABLE `t` MODIFY COLUMN `c` timestamp NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP',
      },
    );
    expect(
      buildMysqlModify(
        'mysql',
        '`t`',
        'c',
        { ...ts, extra: 'auto_increment' },
        { nullable: true },
        escape,
      ),
    ).toHaveProperty('skip');
    expect(
      buildMysqlModify(
        'mysql',
        '`t`',
        'c',
        { ...ts, extra: 'VIRTUAL GENERATED' },
        { nullable: true },
        escape,
      ),
    ).toHaveProperty('skip');
    expect(
      buildMysqlModify('mysql', '`t`', 'c', info, { type: { kind: 'text' } }, escape),
    ).toHaveProperty('skip');
  });
});

describe('classifyUniqueAddError', () => {
  it('tells a lost race from duplicate data', () => {
    expect(classifyUniqueAddError({ parent: { code: '42P07' } })).toBe('exists');
    expect(classifyUniqueAddError({ parent: { code: '42710' } })).toBe('exists');
    expect(
      classifyUniqueAddError({ parent: { errno: 1061, code: 'ER_DUP_KEYNAME' } }),
    ).toBe('exists');
    expect(classifyUniqueAddError({ name: 'SequelizeUniqueConstraintError' })).toBe(
      'duplicates',
    );
    expect(classifyUniqueAddError({ parent: { code: '23505' } })).toBe('duplicates');
    expect(classifyUniqueAddError({ parent: { errno: 1062 } })).toBe('duplicates');
    expect(classifyUniqueAddError(new Error('boom'))).toBe('other');
  });
});

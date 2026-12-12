import { detectColumnDrift, sqlTypeFamily } from '../schemaDrift.js';

describe('sqlTypeFamily', () => {
  it.each([
    ['CHARACTER VARYING(255)', 'string'],
    ['VARCHAR(255)', 'string'],
    ['INT(11)', 'integer'],
    ['INTEGER', 'integer'],
    ['int unsigned', 'integer'],
    ['TINYINT(1)', 'boolean'],
    ['BOOLEAN', 'boolean'],
    ['TIMESTAMP WITH TIME ZONE', 'datetime'],
    ['DATETIME', 'datetime'],
    ['DOUBLE PRECISION', 'float'],
    ['JSONB', 'json'],
  ])('%s -> %s', (type, family) => {
    expect(sqlTypeFamily(type)).toBe(family);
  });
  it('does not classify what it cannot compare safely', () => {
    expect(sqlTypeFamily('ARRAY')).toBeUndefined();
    expect(sqlTypeFamily('VARCHAR(255)[]')).toBeUndefined();
    expect(sqlTypeFamily('USER-DEFINED')).toBeUndefined();
    expect(sqlTypeFamily('CHAR(36) BINARY')).toBe('string');
    expect(sqlTypeFamily(undefined)).toBeUndefined();
  });
});

describe('detectColumnDrift', () => {
  it('reports nothing when equivalent dialect spellings match', () => {
    expect(
      detectColumnDrift(
        {
          id: { type: 'INTEGER', allowNull: false, primaryKey: true },
          email: { type: 'CHARACTER VARYING(255)', allowNull: false },
          bio: { type: 'TEXT', allowNull: true },
          flag: { type: 'TINYINT(1)', allowNull: true },
        },
        {
          id: { sqlType: 'INTEGER', allowNull: false, primaryKey: true },
          email: { sqlType: 'VARCHAR(255)', allowNull: false },
          bio: { sqlType: 'TEXT', allowNull: true },
          flag: { sqlType: 'TINYINT(1)', allowNull: true },
        },
      ),
    ).toEqual([]);
  });

  it('reports type and nullability drift but ignores missing columns and unknown types', () => {
    expect(
      detectColumnDrift(
        {
          age: { type: 'INTEGER', allowNull: true },
          email: { type: 'CHARACTER VARYING(255)', allowNull: false },
          tags: { type: 'ARRAY', allowNull: true },
          legacy: { type: 'TEXT', allowNull: true },
        },
        {
          age: { sqlType: 'VARCHAR(255)', allowNull: true },
          email: { sqlType: 'VARCHAR(255)', allowNull: true },
          tags: { sqlType: 'VARCHAR(255)[]', allowNull: true },
          nick: { sqlType: 'VARCHAR(255)', allowNull: true },
        },
      ),
    ).toEqual([
      { column: 'age', kind: 'type', database: 'INTEGER', model: 'VARCHAR(255)' },
      { column: 'email', kind: 'nullability', database: 'NOT NULL', model: 'NULL' },
    ]);
  });
});

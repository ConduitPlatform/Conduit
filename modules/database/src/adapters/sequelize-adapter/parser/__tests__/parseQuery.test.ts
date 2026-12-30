import { afterAll, describe, expect, it } from '@jest/globals';
import { DataTypes, Sequelize } from 'sequelize';
import { parseQuery } from '../index.js';

const compiledFields = {
  name: { type: 'String' },
  key: 'String',
  tags: ['String'],
  items: [{ type: 'JSON' }],
  tree: { type: ['String'] },
  meta: { type: 'JSON' },
  address: { codes: ['String'], city: 'String' },
};
const schema = { name: 'Doc', collectionName: 'cnd_Doc', compiledFields };
const sequelize = new Sequelize({
  dialect: 'sqlite',
  storage: ':memory:',
  logging: false,
});
const label = { originalSchema: { name: 'Label' }, sequelize };
const relations = { friend: label, members: [label] } as any;

const model = sequelize.define('Doc', {
  _id: { type: DataTypes.STRING, primaryKey: true },
  meta: DataTypes.JSON,
});

function parse(query: Record<string, any>, dialect = 'sqlite') {
  return parseQuery(schema, query, dialect, relations, {}, ['address.codes'], {
    address_codes: 'address.codes',
  });
}

/** The WHERE clause SQLite would run, without table names and parentheses. */
function where(query: Record<string, any>, dialect?: string): string {
  const generator = (sequelize.getQueryInterface() as any).queryGenerator;
  return generator
    .getWhereConditions(parse(query, dialect).query, 'Doc', model)
    .replace(/`Doc`\.|[()]/g, '');
}

describe('parseQuery', () => {
  afterAll(() => sequelize.close());

  it.each(['name', 'tags', 'tree', 'meta', 'friend', 'members', 'address.codes'])(
    'matches nothing for an empty $in and everything for an empty $nin on %s',
    field => {
      expect(where({ [field]: { $in: [] } })).toBe('1 = 0');
      expect(where({ [field]: { $in: [], $ne: 'A' } })).toBe('1 = 0');
      expect(where({ $and: [{ [field]: { $in: [] } }] })).toBe('1 = 0');
      expect(where({ [field]: { $nin: [] } })).toBe('NOT 1 = 0');
      expect(where({ [field]: { $not: { $in: [] } } })).toBe('NOT 1 = 0');
    },
  );

  it('looks up array relations in their join table', () => {
    const owners = 'SELECT `Doc` FROM `cnd_Doc_Label` WHERE `Label` IN';
    expect(where({ members: 'a' })).toBe(`\`_id\` IN ${owners} 'a'`);
    expect(where({ members: { $in: ["it's", 'b'] } })).toBe(
      `\`_id\` IN ${owners} 'it''s', 'b'`,
    );
    expect(where({ members: { $ne: 'a' } })).toBe(`NOT \`_id\` IN ${owners} 'a'`);
    // an UPDATE would take it for a bind parameter
    expect(where({ members: '$1' })).toBe('1 = 0');
  });

  it.each([{ $in: [] }, { $nin: [] }, { $in: ['a'] }, { $ne: 'a' }])(
    'does not join an array relation for %j',
    filter => expect(parse({ members: filter }).requiredRelations).toEqual([]),
  );

  it.each<[Record<string, any>, string]>([
    [{ name: { $nin: ['A'] }, key: '1' }, "NOT `name` IN 'A' AND `key` = '1'"],
    [
      { name: { $nin: ['A'] }, key: { $nin: ['1'] } },
      "NOT `name` IN 'A' AND NOT `key` IN '1'",
    ],
    [
      { name: { $nin: ['A'] }, $and: [{ key: '1' }] },
      "`key` = '1' AND NOT `name` IN 'A'",
    ],
    [
      { name: { $gt: 'A', $nin: ['B'], $lt: 'C' } },
      "NOT `name` IN 'B' AND `name` > 'A' AND `name` < 'C'",
    ],
    [{ name: { $not: { $in: ['A'] } } }, "NOT `name` IN 'A'"],
  ])('keeps every condition of %j', (query, sql) => {
    expect(where(query)).toBe(sql);
  });

  it('keeps the other operators next to $in on an array column', () => {
    const sql = where({ tags: { $in: ['a'], $ne: 'b' } });
    expect(sql).toMatch(/tags.*';a;'.* AND NOT .*tags.*';b;'/);
  });

  it('keeps the operators next to $exists', () => {
    const sql = "`name` IS NOT NULL AND `name` != 'A'";
    expect(where({ name: { $ne: 'A', $exists: true } })).toBe(sql);
    expect(where({ name: { $exists: true, $ne: 'A' } })).toBe(sql);
  });

  it('keeps every path of a JSON field', () => {
    const sql = where({ 'meta.a': 'p', 'meta.b': '1' });
    expect(sql).toContain(`'$."a"' = 'p'`);
    expect(sql).toContain(`'$."b"' = '1'`);
  });

  it.each([
    ['postgres', 'tags', 'a', `\`tags\` && E'{"a"}'`],
    ['postgres', 'tree', `"\\'$`, `\`tree\` && E'{"\\\\"\\\\\\\\''\\x24"}'`],
    ['mysql', 'tags', 'a.', "`tags` REGEXP '?-i?:\\\\A|;?:a\\\\.?:;|\\\\z'"],
    ['sqlite', 'tags', 'a', 'SELECT _id FROM `cnd_Doc` WHERE instr'],
    ['sqlite', 'tree', 'a', 'json_each`cnd_Doc`.`tree` AS item'],
  ])('%s: looks for a scalar in %s', (dialect, field, item, sql) => {
    const contains = where({ [field]: { $in: [item] } }, dialect);
    expect(contains).toContain(sql);
    expect(where({ [field]: item }, dialect)).toBe(contains);
    expect(where({ [field]: { $eq: item } }, dialect)).toBe(contains);
    expect(where({ [field]: { $ne: item } }, dialect)).toBe(`NOT ${contains}`);
    expect(where({ [field]: { $nin: [item] } }, dialect)).toBe(`NOT ${contains}`);
  });

  it.each([
    ['mysql', 'tags'],
    ['mysql', 'tree'],
    ['mariadb', 'tags'],
    ['mariadb', 'tree'],
  ])('%s: looks for many items of %s in parts', (dialect, field) => {
    const items = Array.from({ length: 250 }, (_, i) => `${i}`.padStart(36, 'a'));
    const contains = where({ [field]: { $in: items } }, dialect);
    const patterns = contains.split(' OR ');
    expect(patterns.length).toBeGreaterThan(1);
    expect(patterns.every(p => p.includes('REGEXP') && p.length < 10000)).toBe(true);
    expect(items.every(item => contains.includes(item))).toBe(true);
    expect(where({ [field]: { $nin: items } }, dialect)).toBe(`NOT ${contains}`);
  });

  it.each([
    ['sqlite', 'tags', "`tags` = ''"],
    ['sqlite', 'items', "`items` = '[]'"],
    ['sqlite', 'tree', "`tree` = '[]'"],
    ['sqlite', 'meta', "`meta` = '[]'"],
    ['sqlite', 'address.codes', "`address_codes` = ''"],
    ['mysql', 'tree', "`tree` = CAST'[]' AS JSON"],
    ['postgres', 'tags', "`tags` = '{}'"],
    ['postgres', 'tree', "`tree` = '{}'"],
    ['postgres', 'meta', "`meta` = '[]'"],
    ['sqlite', 'name', '1 = 0'],
    ['sqlite', 'members', '`_id` NOT IN SELECT `Doc` FROM `cnd_Doc_Label`'],
  ])('%s: compares %s with an empty array', (dialect, field, sql) => {
    expect(where({ [field]: [] }, dialect)).toBe(sql);
    expect(where({ [field]: { $eq: [] } }, dialect)).toBe(sql);
    expect(where({ [field]: { $ne: [] } }, dialect)).toBe(`NOT ${sql}`);
  });

  it('leaves empty and undefined conditions as they were', () => {
    expect(parse({}).query).toBeUndefined();
    expect(parse({ name: {} }).query).toBeUndefined();
    expect(parse({ name: undefined }).query).toBeUndefined();
    expect(parse({ name: { $gte: undefined } }).query).toBeUndefined();
    expect(parse({ name: { $in: undefined } }).query).toBeUndefined();
    expect(where({ $or: [] })).toBe('0 = 1');
  });
});

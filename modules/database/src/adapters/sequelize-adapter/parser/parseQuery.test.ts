import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DataTypes, Sequelize } from 'sequelize';
import { parseQuery } from './index.js';

const compiledFields = {
  name: { type: 'String' },
  key: 'String',
  tags: ['String'],
  items: [{ type: 'JSON' }],
  tree: { type: ['String'] },
  meta: { type: 'JSON' },
  address: { codes: ['String'], city: 'String' },
};
const label = { originalSchema: { name: 'Label' } };
const schema = { name: 'Doc', collectionName: 'cnd_Doc', compiledFields };
const relations = { friend: label, members: [label] } as any;

const sequelize = new Sequelize({
  dialect: 'sqlite',
  storage: ':memory:',
  logging: false,
});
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
  after(() => sequelize.close());

  for (const field of [
    'name',
    'tags',
    'tree',
    'meta',
    'friend',
    'members',
    'address.codes',
  ]) {
    it(`matches nothing for an empty $in and everything for an empty $nin on ${field}`, () => {
      assert.equal(where({ [field]: { $in: [] } }), '1 = 0');
      assert.equal(where({ [field]: { $in: [], $ne: 'A' } }), '1 = 0');
      assert.equal(where({ $and: [{ [field]: { $in: [] } }] }), '1 = 0');
      assert.equal(where({ [field]: { $nin: [] } }), 'NOT 1 = 0');
      assert.equal(where({ [field]: { $not: { $in: [] } } }), 'NOT 1 = 0');
    });
  }

  it('does not join a relation for an empty list', () => {
    assert.deepEqual(parse({ members: { $in: [] } }).requiredRelations, []);
    assert.deepEqual(parse({ members: { $nin: [] } }).requiredRelations, []);
    assert.deepEqual(parse({ members: { $in: ['a'] } }).requiredRelations, ['members']);
  });

  const combined: [Record<string, any>, string][] = [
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
  ];
  for (const [query, sql] of combined) {
    it(`keeps every condition of ${JSON.stringify(query)}`, () => {
      assert.equal(where(query), sql);
    });
  }

  it('keeps the other operators next to $in on an array column', () => {
    const sql = where({ tags: { $in: ['a'], $ne: 'b' } });
    assert.match(sql, /tags.*';a;'.* AND NOT .*tags.*';b;'/);
  });

  it('keeps the operators next to $exists', () => {
    const sql = "`name` IS NOT NULL AND `name` != 'A'";
    assert.equal(where({ name: { $ne: 'A', $exists: true } }), sql);
    assert.equal(where({ name: { $exists: true, $ne: 'A' } }), sql);
  });

  it('keeps every path of a JSON field', () => {
    const sql = where({ 'meta.a': 'p', 'meta.b': '1' });
    assert.ok(sql.includes(`'$."a"' = 'p'`));
    assert.ok(sql.includes(`'$."b"' = '1'`));
  });

  const lists: [string, string, string, string][] = [
    ['postgres', 'tags', 'a', `\`tags\` && E'{"a"}'`],
    ['postgres', 'tree', `"\\'$`, `\`tree\` && E'{"\\\\"\\\\\\\\''\\x24"}'`],
    ['mysql', 'tags', 'a.', "`tags` REGEXP '?-i?:\\\\A|;?:a\\\\.?:;|\\\\z'"],
    ['sqlite', 'tags', 'a', 'SELECT _id FROM `cnd_Doc` WHERE instr'],
    ['sqlite', 'tree', 'a', 'json_each`cnd_Doc`.`tree` AS item'],
  ];
  for (const [dialect, field, item, sql] of lists) {
    it(`${dialect}: looks for a scalar in ${field}`, () => {
      const contains = where({ [field]: { $in: [item] } }, dialect);
      assert.ok(contains.includes(sql), contains);
      assert.equal(where({ [field]: item }, dialect), contains);
      assert.equal(where({ [field]: { $eq: item } }, dialect), contains);
      assert.equal(where({ [field]: { $ne: item } }, dialect), `NOT ${contains}`);
      assert.equal(where({ [field]: { $nin: [item] } }, dialect), `NOT ${contains}`);
    });
  }

  for (const dialect of ['mysql', 'mariadb']) {
    for (const field of ['tags', 'tree']) {
      it(`${dialect}: looks for many items of ${field} in parts`, () => {
        const items = Array.from({ length: 250 }, (_, i) => `${i}`.padStart(36, 'a'));
        const contains = where({ [field]: { $in: items } }, dialect);
        const patterns = contains.split(' OR ');
        assert.ok(patterns.length > 1);
        assert.ok(patterns.every(p => p.includes('REGEXP') && p.length < 10000));
        assert.ok(items.every(item => contains.includes(item)));
        assert.equal(where({ [field]: { $nin: items } }, dialect), `NOT ${contains}`);
      });
    }
  }

  const empty: [string, string, string][] = [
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
  ];
  for (const [dialect, field, sql] of empty) {
    it(`${dialect}: compares ${field} with an empty array`, () => {
      assert.equal(where({ [field]: [] }, dialect), sql);
      assert.equal(where({ [field]: { $eq: [] } }, dialect), sql);
      assert.equal(where({ [field]: { $ne: [] } }, dialect), `NOT ${sql}`);
    });
  }

  it('leaves empty and undefined conditions as they were', () => {
    assert.equal(parse({}).query, undefined);
    assert.equal(parse({ name: {} }).query, undefined);
    assert.equal(parse({ name: undefined }).query, undefined);
    assert.equal(parse({ name: { $gte: undefined } }).query, undefined);
    assert.equal(parse({ name: { $in: undefined } }).query, undefined);
    assert.equal(where({ $or: [] }), '0 = 1');
  });
});

import { describe, expect, it } from '@jest/globals';
import { type Indexable, SQLDataType, TYPE } from '@conduitplatform/grpc-sdk';
import {
  assertFilterableFields,
  buildFilter,
  filterParams,
  getFilterableFields,
  keepFilterableFields,
} from '../listFilters.js';

const fields: Indexable = {
  title: TYPE.String,
  status: { type: TYPE.String, enum: ['draft', 'published'] },
  views: TYPE.Number,
  exact: { type: TYPE.Number, sqlType: SQLDataType.DOUBLE },
  published: TYPE.Boolean,
  at: TYPE.Date,
  author: { type: TYPE.Relation, model: 'User' },
  secret: { type: TYPE.String, select: false },
  embedding: { type: TYPE.Vector, dimensions: 3 },
  embeddingSourceHash: TYPE.String,
  meta: TYPE.JSON,
  tags: [TYPE.String],
  typedTags: { type: [TYPE.String] },
  editors: [{ type: TYPE.Relation, model: 'User' }],
  address: { city: TYPE.String },
  typedAddress: { type: { city: TYPE.String } },
  opens: { type: TYPE.Date, sqlType: SQLDataType.TIME },
};
const schema = (filterableFields?: unknown, more: Indexable = {}, options = {}): any => ({
  fields: { ...fields, ...more },
  modelOptions: {
    ...options,
    conduit: { cms: { crudOperations: { read: { filterableFields } } } },
  },
});
const all = ['title', 'status', 'views', 'exact', 'published', 'at', 'author'];
const build = (params: Indexable, engine = 'PostgreSQL') =>
  buildFilter(schema(all), engine, params);
const refused = (message: string) =>
  expect.objectContaining({
    conduitCode: 'LIST_FILTER_INVALID',
    message: expect.stringContaining(`"${message}"`),
  });
const errorOf = (call: () => unknown) => {
  try {
    call();
  } catch (e) {
    return e;
  }
};

describe('filterable fields of a schema', () => {
  it('is off only without a list', () => {
    expect(getFilterableFields(schema().modelOptions)).toBeNull();
    expect(getFilterableFields(schema(null).modelOptions)).toBeNull();
    expect(getFilterableFields({})).toBeNull();
    expect(getFilterableFields(schema([]).modelOptions)).toEqual([]);
    expect(getFilterableFields(schema('title').modelOptions)).toEqual([]);
  });

  it('accepts the supported types and what every schema has', () => {
    const list = [...all, '_id', 'createdAt', 'updatedAt'];
    expect(() => assertFilterableFields(schema(), list)).not.toThrow();
    expect(() => assertFilterableFields(schema(), [])).not.toThrow();
  });

  it.each([
    ...['secret', 'embedding', 'embeddingSourceHash', 'meta', 'tags', 'typedTags'],
    ...['editors', 'address', 'typedAddress', 'opens'],
  ])("refuses '%s'", field => {
    expect(() => assertFilterableFields(schema(), ['title', field])).toThrow(
      `Filterable field '${field}' cannot be used in a filter`,
    );
  });

  it.each(['missing', 'address.city', 'constructor', '__proto__', ''])(
    "refuses '%s', which does not exist",
    field => {
      expect(() => assertFilterableFields(schema(), [field])).toThrow(
        `Filterable field '${field}' does not exist`,
      );
    },
  );

  it('refuses timestamps that the schema does not have', () => {
    const without = schema([], {}, { timestamps: false });
    expect(() => assertFilterableFields(without, ['createdAt'])).toThrow(
      'does not exist',
    );
  });

  it('refuses the virtual id of a SQL table with its own primary key', () => {
    const own = schema([], { number: { type: TYPE.Number, primaryKey: true } });
    expect(() => assertFilterableFields(own, ['_id'])).toThrow('cannot be used');
    expect(() => assertFilterableFields(own, ['number'])).not.toThrow();
  });

  it.each(['skip', 'limit', 'sort', 'populate', 'scope', 'params'])(
    "refuses a field named '%s'",
    field => {
      const own = schema([], { [field]: TYPE.String });
      expect(() => assertFilterableFields(own, [field])).toThrow(
        `Filterable field '${field}' needs the query parameter '${field}', which is taken`,
      );
    },
  );

  it('refuses two fields with the same parameter', () => {
    const own = schema([], { views_gte: TYPE.String });
    expect(() => assertFilterableFields(own, ['views', 'views_gte'])).toThrow(
      "needs the query parameter 'views_gte', which is taken",
    );
    expect(() => assertFilterableFields(own, ['views_gte', 'views'])).toThrow('taken');
    expect(() => assertFilterableFields(own, ['views', 'views'])).toThrow('taken');
    expect(() => assertFilterableFields(own, ['views_gte'])).not.toThrow();
  });

  it('refuses anything but a short list of names', () => {
    const invalid = { conduitCode: 'SCHEMA_OPTIONS_INVALID' };
    for (const list of ['title', { title: true }, [1], [['title']], [null]]) {
      expect(errorOf(() => assertFilterableFields(schema(), list))).toMatchObject(
        invalid,
      );
    }
    const names = Array.from({ length: 21 }, (_, i) => `f${i}`);
    const own = schema([], Object.fromEntries(names.map(n => [n, TYPE.String])));
    expect(() => assertFilterableFields(own, names.slice(1))).not.toThrow();
    expect(() => assertFilterableFields(own, names)).toThrow('at most 20 fields');
  });

  it('keeps what can still be used', () => {
    const { kept, problems } = keepFilterableFields(schema(), ['gone', 'title', 'meta']);
    expect(kept).toEqual(['title']);
    expect([...problems.keys()]).toEqual(['gone', 'meta']);
  });
});

describe('parameters of the list route', () => {
  it('are texts, with the operators of the type', () => {
    const params = filterParams(schema(['title', 'published', 'views', 'gone']));
    expect(Object.keys(params)).toEqual([
      ...['title', 'title_in', 'published'],
      ...['views', 'views_in', 'views_gt', 'views_gte', 'views_lt', 'views_lte'],
    ]);
    expect(params.views_lte).toEqual({
      type: TYPE.String,
      description: "Filter: lte on 'views' (Number)",
    });
    expect((params.views_in as any).type).toEqual([TYPE.String]);
  });

  it('include the fields of extensions', () => {
    const extended = { ...schema(['extra']), compiledFields: { extra: TYPE.Boolean } };
    expect(Object.keys(filterParams(extended))).toEqual(['extra']);
  });
});

describe('filter of a request', () => {
  it('ignores everything without a list', () => {
    expect(buildFilter(schema(), 'MongoDB', { title: 'x', other: 1 })).toEqual({});
  });

  it('ignores the other parameters of the route', () => {
    const params = { skip: 1, limit: 2, sort: ['x'], populate: ['y'], scope: 'z' };
    expect(build({ ...params, title: undefined })).toEqual({});
  });

  it('refuses a filter that the router still knows', () => {
    const { title } = { title: 'x' };
    expect(errorOf(() => buildFilter(schema([]), 'MongoDB', { title }))).toEqual(
      refused("Filtering by 'title' is not allowed"),
    );
    // listed, but no longer a field that can be used
    expect(
      errorOf(() => buildFilter(schema(['meta']), 'MongoDB', { meta: 'x' })),
    ).toEqual(refused("Filtering by 'meta' is not allowed"));
  });

  it('is a new object each time', () => {
    const params = { title: 'x' };
    expect(build(params)).toEqual({ title: { $eq: 'x' } });
    expect(build(params).title).not.toBe(build(params).title);
  });

  it('joins the operators of a field', () => {
    expect(build({ views_gte: '1', views_lt: '5', title_in: ['a', 'b'] })).toEqual({
      views: { $gte: 1, $lt: 5 },
      title: { $in: ['a', 'b'] },
    });
  });

  it('accepts 8 filters and 100 values', () => {
    const eight = {
      ...{ views: '1', views_gt: '1', views_gte: '1', views_lt: '1', views_lte: '1' },
      ...{ title: 'x', status: 'draft', published: 'true' },
    };
    expect(() => build(eight)).not.toThrow();
    expect(errorOf(() => build({ ...eight, at: '2026-01-01' }))).toEqual(
      refused('A request accepts at most 8 filters'),
    );
    const values = Array.from({ length: 100 }, (_, i) => `${i}`);
    expect(build({ views_in: values }).views.$in).toHaveLength(100);
    expect(errorOf(() => build({ views_in: [...values, 'x'] }))).toEqual(
      refused("Filter 'views_in' accepts at most 100 values"),
    );
  });

  it.each<[string, unknown]>([
    ['title', ''],
    ['title', '  '],
    ['title', null],
    ['title', { $ne: 'x' }],
    ['views', ''],
    ['published', ''],
    ['at', ' '],
  ])('refuses %s without a value (%j)', (name, value) => {
    expect(errorOf(() => build({ [name]: value }))).toEqual(
      refused(`Filter '${name}' needs a value`),
    );
  });

  it.each<[unknown]>([
    [[]],
    [['']],
    [['a', ' ']],
    [[null]],
    [[{ $ne: 1 }]],
    ['a'],
    [null],
  ])('refuses the list %j', value => {
    expect(errorOf(() => build({ title_in: value }))).toEqual(
      refused("Filter 'title_in' needs at least one value and no blank values"),
    );
  });

  it('checks texts', () => {
    expect(build({ title: ' a ' })).toEqual({ title: { $eq: ' a ' } });
    expect(build({ title: 'null' })).toEqual({ title: { $eq: 'null' } });
    expect(() => build({ title: 'x'.repeat(1024) })).not.toThrow();
    expect(() => build({ title: 'x'.repeat(1025) })).toThrow('at most 1024 characters');
    expect(() => build({ title: 'a\0' })).toThrow('null character');
    expect(() => build({ status: 'other' })).toThrow('one of the values');
    expect(() => build({ status_in: ['draft', 'other'] })).toThrow('one of the values');
  });

  it.each<[string, number]>([
    ...([
      ['0', 0],
      ['-1.5', -1.5],
      ['1e3', 1000],
      ['2.5E-1', 0.25],
    ] as any),
    ['9007199254740991', 9007199254740991],
  ])('reads the number %s', (value, number) => {
    expect(build({ exact: value })).toEqual({ exact: { $eq: number } });
  });

  it.each([
    ...['12abc', '0x10', 'NaN', 'Infinity', '1e999', ' 1', '1,5', '+1', '.5', '1.'],
    ...['9007199254740993', 'null', 'true'],
  ])("refuses the number '%s'", value => {
    expect(errorOf(() => build({ exact_lte: value }))).toEqual(
      refused("Filter 'exact_lte' must be a number"),
    );
  });

  it('rounds to 4 bytes where the column has them', () => {
    const rounded = Math.fround(30.1);
    for (const engine of ['mysql', 'mariadb']) {
      expect(build({ views: '30.1' }, engine)).toEqual({ views: { $eq: rounded } });
      expect(build({ views_in: ['30.1'] }, engine)).toEqual({
        views: { $in: [rounded] },
      });
      expect(build({ exact: '30.1' }, engine)).toEqual({ exact: { $eq: 30.1 } });
    }
    for (const engine of ['MongoDB', 'PostgreSQL', 'sqlite']) {
      expect(build({ views: '30.1' }, engine)).toEqual({ views: { $eq: 30.1 } });
    }
  });

  it('reads booleans', () => {
    expect(build({ published: 'true' })).toEqual({ published: { $eq: true } });
    expect(build({ published: 'false' })).toEqual({ published: { $eq: false } });
    for (const published of ['1', 'yes', 'TRUE', 'null']) {
      expect(() => build({ published })).toThrow('must be true or false');
    }
  });

  it.each([
    ['2026-01-31', '2026-01-31T00:00:00.000Z'],
    ['2024-02-29', '2024-02-29T00:00:00.000Z'],
    ['2026-01-31T09:30Z', '2026-01-31T09:30:00.000Z'],
    ['2026-01-31T09:30:15.5Z', '2026-01-31T09:30:15.500Z'],
    ['2026-01-31T01:00:00+02:00', '2026-01-30T23:00:00.000Z'],
  ])('reads the date %s', (value, date) => {
    expect(build({ at: value })).toEqual({ at: { $eq: new Date(date) } });
  });

  it.each([
    ...['2026-02-30', '2026-02-30T10:00:00Z', '2026-02-29', '2026-13-01', '2026-01-00'],
    ...['2026-01-31T25:00:00Z', '2026-01-31T09:30:00', '2026-01-31T09:30:00 02:00'],
    ...['2026-1-1', '2026', '1767225600000', '31/01/2026', 'now', 'null'],
    ...['0000-01-01', '9999-12-31T23:00:00-10:00', '2026-01-31T09:30:15.1234Z'],
  ])("refuses the date '%s'", value => {
    expect(errorOf(() => build({ at_gt: value }))).toEqual(
      refused("Filter 'at_gt' must be a date, like 2026-01-31 or 2026-01-31T09:30:00Z"),
    );
  });

  it('reads the ids of the database', () => {
    const objectId = '65A1B2C3D4E5F60718293A4B';
    const uuid = 'C93CAB4D-B2D6-462F-A299-8BE640F4AF41';
    const id = (author: string, engine: string) => build({ author }, engine).author.$eq;
    expect(id(objectId, 'MongoDB')).toBe(objectId.toLowerCase());
    expect(id(uuid, 'PostgreSQL')).toBe(uuid.toLowerCase());
    expect(() => id(uuid, 'MongoDB')).toThrow('must be an id');
    expect(() => id(objectId, 'mariadb')).toThrow('must be an id');
    expect(() => id('null', 'MongoDB')).toThrow('must be an id');
  });
});

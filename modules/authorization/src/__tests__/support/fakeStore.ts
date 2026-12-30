import { ObjectIndex, Relationship } from '../../models/index.js';

type Fields = Partial<ObjectIndex> & Partial<Relationship>;
type Row = Fields & { _id: string };
type Query = Record<string, unknown>;
type Options = {
  sort?: Record<string, 1 | -1>;
  limit?: number;
  readPreference?: string;
};

/** Just enough of a model for the queries of the index jobs. */
export class FakeStore {
  rows: Row[] = [];
  /** Every read there was. */
  reads: { query: Query; options?: Options }[] = [];
  private nextId = 1;
  /** Runs after every findMany has read; lets a test pause a job holding a stale result. */
  afterFind: (query: Query) => Promise<void> = async () => {};

  /** As the database compares ids: `utf8mb4_general_ci` ignores their case. */
  constructor(private readonly collate = (value: string) => value) {}

  /** Inserts with the schema defaults, like the real model. */
  seed(rows: Fields[]) {
    for (const row of rows) {
      this.rows.push({
        entityPermission: '',
        relation: '',
        inheritanceTree: [],
        ...row,
        // zero-padded so string order is insertion order, like ObjectIds
        _id: String(this.nextId++).padStart(6, '0'),
      });
    }
  }

  findMany = async (query: Query, options?: Options) => {
    this.reads.push({ query, options });
    let result = this.rows
      .filter(row => this.matches(row, query))
      .map(row => ({ ...row }));
    const sort = Object.entries(options?.sort ?? {});
    result.sort((a, b) => {
      for (const [field, direction] of sort) {
        const order = this.compare(a[field as keyof Row], b[field as keyof Row]);
        if (order) return order * direction;
      }
      return 0;
    });
    if (options?.limit) result = result.slice(0, options.limit);
    await this.afterFind(query);
    return result;
  };

  findOne = async (query: Query, options?: Options) =>
    (await this.findMany(query, options))[0] ?? null;

  createMany = async (rows: Partial<ObjectIndex>[]) => {
    this.seed(rows);
    return rows;
  };

  updateMany = async (query: Query, update: Partial<ObjectIndex>) => {
    for (const row of this.rows) {
      if (this.matches(row, query)) Object.assign(row, update);
    }
  };

  deleteMany = async (query: Query) => {
    this.rows = this.rows.filter(row => !this.matches(row, query));
  };

  entitiesOf(subject: string) {
    return this.rows.filter(row => row.subject === subject);
  }

  private compare(a: unknown, b: unknown) {
    const [left, right] = [a, b].map(value => this.collate(value as string));
    return left < right ? -1 : left > right ? 1 : 0;
  }

  private matches(row: Row, query: Query): boolean {
    return Object.entries(query).every(([field, condition]) => {
      if (field === '$and') {
        return (condition as Query[]).every(q => this.matches(row, q));
      }
      if (field === '$or') return (condition as Query[]).some(q => this.matches(row, q));
      const value = row[field as keyof Row];
      const values = Array.isArray(value) ? value : [value];
      const equals = (other: unknown) => values.some(one => !this.compare(one, other));
      if (!condition || typeof condition !== 'object') return equals(condition);
      return Object.entries(condition).every(([operator, operand]) => {
        const order = () => this.compare(value, operand);
        if (operator === '$in') return (operand as unknown[]).some(equals);
        if (operator === '$nin') return !(operand as unknown[]).some(equals);
        if (operator === '$ne') return !equals(operand);
        if (operator === '$gt') return order() > 0;
        if (operator === '$gte') return order() >= 0;
        if (operator === '$lte') return order() <= 0;
        throw new Error(`FakeStore does not know ${operator}`);
      });
    });
  }
}

import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { UnrecoverableError } from 'bullmq';
import { FakeStore } from '../../__tests__/support/fakeStore.js';
import { ObjectIndex, Relationship, ResourceDefinition } from '../../models/index.js';
import { computeRelationTuple } from '../index.js';
import {
  Definitions,
  isGiven,
  Relation,
  rowsOf as rowsOfResources,
  rowsThrough,
} from '../relationPaths.js';

const node = (permissions: Record<string, string[]>, subjects = ['*']) => ({
  relations: { owner: ['User'], parent: subjects },
  permissions,
});
const DEFINITIONS: Record<string, ReturnType<typeof node>> = {
  User: { relations: { owner: [], parent: [] }, permissions: {} },
  Folder: node({ read: ['owner', 'parent->read'] }),
  Mutual: node({
    read: ['owner', 'parent->read', 'parent->write'],
    write: ['owner', 'parent->read', 'parent->write'],
  }),
};

describe('rowsThrough', () => {
  let store: FakeStore;

  const start = (collate?: (value: string) => string) => {
    store = new FakeStore(collate);
    jest
      .spyOn(Relationship, 'getInstance')
      .mockReturnValue(store as unknown as Relationship);
  };
  const parent = (subject: string, object: string): Relation => ({
    ...{ subject, relation: 'parent', object },
  });
  const tupleOf = ({ subject, relation, object }: Relation) =>
    computeRelationTuple(subject, relation, object);
  const add = (relations: Relation[]) =>
    store.seed(
      relations.map(({ subject, relation, object }) => ({
        ...{ subject, relation, resource: object },
        subjectType: subject.split(':')[0],
        computedTuple: computeRelationTuple(subject, relation, object),
      })),
    );
  const rowsOf = async (relation: Relation) => {
    const rows: Partial<ObjectIndex>[] = [];
    for await (const batch of rowsThrough(relation, 200)) rows.push(...batch);
    return rows;
  };

  beforeEach(() => {
    start();
    jest.spyOn(ResourceDefinition, 'getInstance').mockReturnValue({
      findMany: async ({ name }: { name?: { $in: string[] } }) =>
        Object.entries(DEFINITIONS)
          .filter(([type]) => !name || name.$in.includes(type))
          .map(([type, definition]) => ({ name: type, ...definition })),
    } as unknown as ResourceDefinition);
  });
  afterEach(() => jest.restoreAllMocks());

  const relationReads = () => store.reads.filter(({ options }) => options?.sort);

  describe('with permissions that give each other', () => {
    it.each([['first'], ['middle'], ['last']])(
      'computes no row more than twice when the %s relation comes last',
      async position => {
        const depth = 22;
        const chain = Array.from({ length: depth }, (_, i) =>
          parent(`Mutual:${i}`, `Mutual:${i + 1}`),
        );
        add(chain);
        const at = { first: 0, middle: depth / 2, last: depth - 1 }[position]!;
        const rows = await rowsOf(chain[at]);
        const keys = rows.map(r => `${r.subject} ${r.entity} ${r.entityPermission}`);
        // for each pair of a resource above and one below, read and write from read and write
        const expected = (at + 1) * (depth - at) * 4;
        expect(new Set(keys).size).toBe(expected);
        // the subject of the relation can hold both of them
        expect(rows.length).toBeLessThanOrEqual(2 * expected);
      },
    );
  });

  it('finds for resources the access that it finds for each relation to them', async () => {
    const ids = ['Folder:1', 'Folder:2', 'Mutual:1', 'Mutual:2'];
    const relations = ids.flatMap(subject =>
      ids.filter(id => id !== subject).map(id => parent(subject, id)),
    );
    add([...relations, { subject: 'User:u', relation: 'owner', object: 'Folder:1' }]);
    // Which of the ways that go round in a circle are found depends on where it starts.
    const accessOf = (rows: Partial<ObjectIndex>[]) =>
      [...new Set(rows.map(({ subject, entity }) => `${subject} ${entity}`))].sort();
    const through = (await Promise.all(relations.map(rowsOf))).flat();
    for (const resources of [ids, ids.slice(1, 3)]) {
      const own: Partial<ObjectIndex>[] = [];
      for await (const batch of rowsOfResources(resources, 7)) own.push(...batch);
      const inherited = own.filter(row => row.inheritanceTree!.length);
      const expected = through.filter(row =>
        resources.includes(row.subject!.split('#')[0]),
      );
      expect(accessOf(expected).length).toBeGreaterThan(4);
      expect(accessOf(inherited)).toEqual(accessOf(expected));
      const direct = own.filter(row => !row.inheritanceTree!.length);
      // read, and write where there is one, from the owner
      const permissions = resources.map(id => (id.startsWith('Mutual') ? 2 : 1));
      expect(direct).toHaveLength(permissions.reduce((sum, count) => sum + count, 0));
    }
  });

  describe('with too many ways between two resources', () => {
    /** Folders in pairs, each in both of the pair above: twice as many ways every time. */
    const ladder = (depth: number) =>
      Array.from({ length: depth }, (_, i) =>
        ['a', 'b'].flatMap(above =>
          ['a', 'b'].map(below =>
            parent(`Folder:${i}${above}`, `Folder:${i + 1}${below}`),
          ),
        ),
      ).flat();

    it.each([
      ['above', parent('Folder:30a', 'Folder:end')],
      ['below', parent('Folder:start', 'Folder:0a')],
      ['on both sides', parent('Folder:15a', 'Folder:16a')],
    ])('gives up the job when they are %s the relation', async (_, relation) => {
      add([...ladder(30), relation]);
      const error = await rowsOf(relation).catch(e => e);
      // so that it is not tried again
      expect(error).toBeInstanceOf(UnrecoverableError);
      expect(error.message).toMatch(/^The relations around Folder:\w+ lead to it in too/);
      expect(relationReads().length).toBeLessThan(100);
    });

    it('finishes what is only large', async () => {
      const files = Array.from({ length: 12_000 }, (_, i) =>
        parent('Folder:f', `Folder:file${i}`),
      );
      const top = parent('Folder:top', 'Folder:f');
      add([...files, top]);
      expect(await rowsOf(top)).toHaveLength(files.length + 1);
    });

    it('finishes when there are some', async () => {
      const relation = parent('Folder:6a', 'Folder:end');
      add([...ladder(6), relation]);
      // of 6a itself, and 1, 2, 4, ... ways from each of the two folders further up
      expect(await rowsOf(relation)).toHaveLength(1 + 2 * (2 ** 6 - 1));
    });
  });

  // Postgres reads the whole table by primary key when `_id` alone decides the order.
  it('sorts no read by _id alone, or after a column that has one value', async () => {
    const children = Array.from({ length: 1500 }, (_, i) =>
      parent('Folder:f', `Folder:${i}`),
    );
    const top = parent('Folder:top', 'Folder:f');
    add([...children, top]);
    expect(await rowsOf(top)).toHaveLength(1501);
    const reads = relationReads();
    expect(reads.length).toBeGreaterThan(3);
    for (const { query, options } of reads) {
      const [column, ...rest] = Object.keys(options!.sort!);
      expect(['subject', 'resource']).toContain(column);
      expect(rest).toEqual(['_id']);
      expect(options).toMatchObject({ limit: 1000, readPreference: 'primary' });
      const condition = query[column] as { $in?: string[]; $gte?: string; $lte?: string };
      if (condition.$in) expect(condition.$in.length).toBeGreaterThan(1);
      else expect(condition).toMatchObject({ $gte: expect.any(String) });
    }
  });

  it('pages through the children of several folders', async () => {
    // stored in another order than they are read in, so that `_id` alone is no cursor
    const folders = ['Folder:c', 'Folder:b', 'Folder:a'];
    const children = folders.flatMap((folder, f) =>
      Array.from({ length: 900 }, (_, i) => parent(folder, `Folder:${f}-${i}`)),
    );
    const top = parent('Folder:top', 'Folder:f');
    add([...children, ...folders.map(folder => parent('Folder:f', folder)), top]);
    const subjects = (await rowsOf(top)).map(({ subject }) => subject);
    expect(subjects).toHaveLength(1 + 3 + 2700);
    expect(new Set(subjects).size).toBe(subjects.length);
  });

  it('keeps apart ids that differ only in case where the database does not', async () => {
    start(value => value.toLowerCase());
    const relations = [
      parent('Folder:ROOT', 'Folder:abc'),
      parent('Folder:root', 'Folder:ABC'),
      parent('Folder:abc', 'Folder:low'),
      parent('Folder:ABC', 'Folder:up'),
    ];
    add(relations);
    for (const relation of [relations[0], relations[2]]) {
      const inherited = (await rowsOf(relation)).filter(
        ({ inheritanceTree }) => inheritanceTree!.length === 2,
      );
      expect(inherited).toHaveLength(1);
      expect(inherited[0]).toMatchObject({
        subject: 'Folder:low#read',
        entity: 'Folder:ROOT#owner',
        inheritanceTree: [relations[0], relations[2]].map(tupleOf),
      });
    }
  });

  it('leaves out relations of subjects that pass nothing on', async () => {
    const users = Array.from({ length: 1500 }, (_, i) => parent(`User:${i}`, 'Folder:f'));
    const file = parent('Folder:f', 'Folder:file');
    const top = parent('Folder:top', 'Folder:f');
    add([...users, top, file]);
    const entities = (await rowsOf(file)).map(({ entity }) => entity);
    expect(entities.sort()).toEqual(['Folder:f#owner', 'Folder:top#owner']);
    // a page of what is above each of the two, and one of what is below
    expect(relationReads()).toHaveLength(3);
  });

  it('reads relations of a type that is not defined yet', async () => {
    const file = parent('Folder:f', 'Folder:file');
    add([parent('Later:l', 'Folder:f'), file]);
    expect((await rowsOf(file)).map(({ entity }) => entity)).toEqual(['Folder:f#owner']);
    const { $nin } = relationReads()[0].query.subjectType as { $nin: string[] };
    expect($nin).toContain('User');
    expect($nin).not.toContain('Later');
  });
});

describe('isGiven', () => {
  const definitions = new Definitions();
  beforeEach(async () => {
    const stored = {
      Team: { read: ['member', '*'], edit: ['owner'] },
      Folder: { read: ['parent->read', 'guest'], edit: ['parent->edit'] },
      Doc: { read: ['folder->read', 'folder->edit'], list: ['folder->list'] },
    };
    jest.spyOn(ResourceDefinition, 'getInstance').mockReturnValue({
      findMany: async () =>
        Object.entries(stored).map(([name, permissions]) => ({ name, permissions })),
    } as unknown as ResourceDefinition);
    await definitions.load([...Object.keys(stored), 'Gone']);
  });
  afterEach(() => jest.restoreAllMocks());

  const toFolder = 'Team:t#parent@Folder:f';
  const toDoc = 'Folder:f#folder@Doc:d';
  it.each<[string, string, string, string[], boolean | undefined]>([
    ['a direct row', 'Team:t#read', 'Team:t#member', [], true],
    ['a role that is gone', 'Team:t#edit', 'Team:t#member', [], false],
    ['a permission that is gone', 'Team:t#list', 'Team:t#member', [], false],
    ['everyone', 'Team:t#read', '*', [], true],
    ['everyone no longer', 'Team:t#edit', '*', [], false],
    ['an inherited row', 'Doc:d#read', 'Team:t#member', [toFolder, toDoc], true],
    ['one of another action', 'Doc:d#read', 'Team:t#owner', [toFolder, toDoc], true],
    ['one of a role that is gone', 'Doc:d#read', 'Team:t#boss', [toFolder, toDoc], false],
    [
      'one that is not passed on',
      'Doc:d#list',
      'Team:t#member',
      [toFolder, toDoc],
      false,
    ],
    ['one inherited by everyone', 'Doc:d#read', '*', [toFolder, toDoc], true],
    ['one no longer', 'Folder:f#edit', '*', [toFolder], false],
    ['a type that is gone', 'Gone:g#read', 'Gone:g#member', [], false],
    [
      ...(['a path through one', 'Doc:d#read', 'Team:t#member'] as const),
      ['Team:t#parent@Gone:g', 'Gone:g#folder@Doc:d'],
      false,
    ],
    [
      'an id with #',
      'Folder:a#b#read',
      'Team:t#member',
      ['Team:t#parent@Folder:a#b'],
      true,
    ],
    // whether the relations between them give it is not known
    ['a path without its start', 'Doc:d#read', 'Team:t#member', [toDoc], undefined],
    ['no path', 'Doc:d#read', 'Team:t#member', [], undefined],
    ['everyone written wrong', 'Folder:f#read', 'Team:t#*', [toFolder], undefined],
    ['a helper row of 0.16', 'Doc:d#read', 'Folder:f->read', [toDoc], undefined],
  ])('knows about %s', (_, subject, entity, inheritanceTree, given) => {
    // the other columns do not count
    const row = { subject, entity, inheritanceTree, relation: 'wrong' };
    expect(isGiven(row, definitions)).toBe(given);
  });
});

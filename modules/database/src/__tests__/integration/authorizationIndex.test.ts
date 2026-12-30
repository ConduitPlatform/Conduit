// The authorization index against the access that relations and resource definitions give.
// Runs on SQLite by default; XR_DB_TYPE (mongodb | postgres | mariadb | mysql) and
// XR_DB_URI select another. INDEX_SEEDS=from-to repeats or extends the random scenarios.
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import {
  type AuthorizationIndex,
  compareAccess,
  createAuthorizationIndex,
  type Definitions,
  expectedAccess,
  randomDefinitions,
  randomRelations,
  type Relation,
  runScenario,
  type ScenarioOptions,
  seededRandom,
  tupleOf,
} from './support/authorizationIndex.js';
import { dbType } from './support/moduleDatabase.js';

const [firstSeed, lastSeed] = (process.env.INDEX_SEEDS ?? '1-12').split('-').map(Number);

const DEFINITIONS: Definitions = {
  User: { relations: {}, permissions: {} },
  Team: {
    relations: { member: ['User'], owner: ['User', 'Team'] },
    permissions: { read: ['member', 'owner', 'owner->read'], edit: ['owner'] },
  },
  Folder: {
    relations: { parent: ['Team', 'Folder'], guest: ['User'] },
    permissions: { read: ['parent->read'], edit: ['parent->edit'] },
  },
  Doc: {
    relations: { folder: ['Folder', 'Page'], owner: ['User'] },
    permissions: { read: ['owner', 'folder->read'], edit: ['owner', 'folder->edit'] },
  },
  Page: { relations: { owner: ['User'] }, permissions: { read: ['*'] } },
};

const related = (subject: string, relation: string, object: string): Relation => ({
  subject,
  relation,
  object,
});

describe(`authorization index (${dbType})`, () => {
  let index: AuthorizationIndex;
  const logger = Object.getOwnPropertyDescriptor(ConduitGrpcSdk, 'Logger');

  beforeAll(async () => {
    index = await createAuthorizationIndex();
    const log = () => {};
    Object.defineProperty(ConduitGrpcSdk, 'Logger', {
      configurable: true,
      value: { log, info: log, warn: log, error: log },
    });
  });
  afterAll(async () => {
    if (logger) Object.defineProperty(ConduitGrpcSdk, 'Logger', logger);
    await index?.drop();
  });
  beforeEach(() => index.reset(DEFINITIONS));
  afterEach(() => {
    index.disturb(undefined);
    index.intercept(undefined);
  });

  const create = ({ subject, relation, object }: Relation) =>
    index.relations.createRelation(subject, relation, object);
  const remove = ({ subject, relation, object }: Relation) =>
    index.relations.deleteRelation(subject, relation, object);
  const can = (subject: string, action: string, object: string) =>
    index.permissions.can(subject, action, object);

  /** Stores a relation without indexing it, as a call that failed in between leaves it. */
  const relationRow = (relation: Relation) => {
    const { subject, object } = relation;
    const [subjectType, subjectId] = subject.split(':');
    const [resourceType, resourceId] = object.split(':');
    return {
      ...{ subject, subjectId, subjectType, relation: relation.relation },
      ...{ resource: object, resourceId, resourceType },
      computedTuple: tupleOf(relation),
    };
  };
  const storeOnly = (...relations: Relation[]) =>
    index.adapter.models.Relationship.createMany(relations.map(relationRow));
  const unstore = (relation: Relation) =>
    index.adapter.models.Relationship.deleteMany({ computedTuple: tupleOf(relation) });
  const actorRow = ({ subject, relation, object }: Relation) => {
    const { resource, resourceId, resourceType, computedTuple, ...row } = relationRow({
      ...{ subject, relation, object },
    });
    return {
      ...row,
      entity: `${object}#${relation}`,
      ...{ entityId: resourceId, entityType: resourceType },
    };
  };
  const isExact = async (relations: Relation[], definitions = DEFINITIONS) => {
    const result = await compareAccess(index, relations, definitions);
    expect(result).toMatchObject({ missing: [], extra: [], unbacked: 0 });
    const stored = new Set(
      relations.map(
        ({ subject, relation, object }) => `${subject} ${object}#${relation}`,
      ),
    );
    const actors = await index.rows('ActorIndex');
    expect(actors.filter(row => !stored.has(`${row.subject} ${row.entity}`))).toEqual([]);
  };
  /** Rows that were read before, as a call that got no answer writes them later. */
  const writeAgain = (rows: any[]) =>
    index.adapter.models.ObjectIndex.createMany(
      rows.map(({ _id, createdAt, updatedAt, __v, ...row }) => row),
    );
  const inheritedBy = async (subject: string) =>
    (await index.rows('ObjectIndex'))
      .filter(row => row.subject === subject && row.inheritanceTree.length)
      .map(({ entity, inheritanceTree }) => ({ entity, inheritanceTree }));

  const member = related('User:u', 'member', 'Team:t');
  const teamFolder = related('Team:t', 'parent', 'Folder:f');
  const folderDoc = related('Folder:f', 'folder', 'Doc:d');

  it('computes the expected access', () => {
    const access = expectedAccess([member, teamFolder, folderDoc], DEFINITIONS);
    const held = [...access].flatMap(([target, holders]) =>
      [...holders].map(holder => `${holder} ${target}`),
    );
    expect(held.sort()).toEqual([
      'User:u Doc:d#read',
      'User:u Folder:f#read',
      'User:u Team:t#read',
    ]);
  });

  it.each([
    ['from the bottom up', [folderDoc, teamFolder, member]],
    ['from the top down', [member, teamFolder, folderDoc]],
    ['from the middle', [teamFolder, folderDoc, member]],
  ])('gives inherited access to a chain created %s', async (_, chain) => {
    for (const relation of chain) {
      await create(relation);
      await index.idle();
    }
    expect(await can('User:u', 'read', 'Doc:d')).toBe(true);
    expect(await can('User:u', 'edit', 'Doc:d')).toBe(false);
    expect(
      await index.permissions.findPermissions('User:u', 'read', 'Doc', 0, 10),
    ).toEqual({ resources: ['d'], count: 1 });
    expect(await index.rows('ObjectIndex')).toHaveLength(
      // Team: member and owner read, owner edits; the same on the folder and the document;
      // the document's own owner reads and edits
      3 + 3 + 3 + 2,
    );

    await remove(teamFolder);
    expect(await can('User:u', 'read', 'Doc:d')).toBe(false);
    expect(await can('User:u', 'read', 'Folder:f')).toBe(false);
  });

  it('passes on what is public', async () => {
    await create(related('Page:p', 'folder', 'Doc:d'));
    await index.idle();
    expect(await can('User:other', 'read', 'Doc:d')).toBe(true);
    expect(await can('User:other', 'edit', 'Doc:d')).toBe(false);
  });

  it('keeps stored relations of a type that can no longer be related', async () => {
    await create(member);
    await create(teamFolder);
    await index.adapter.models.ResourceDefinition.updateOne(
      { name: 'Folder' },
      { relations: { parent: ['Folder'], guest: ['User'] } },
    );
    await create(folderDoc);
    await index.idle();
    expect(await can('User:u', 'read', 'Doc:d')).toBe(true);
  });

  it('leaves no access when a relation is deleted while its jobs are waiting', async () => {
    const docs = Array.from({ length: 20 }, (_, i) => `Doc:${i}`);
    await create(member);
    await create(teamFolder);
    index.disturb({ random: seededRandom(1), delay: 0.5, failure: 0 });
    await index.relations.createRelations('Folder:f', 'folder', docs);
    await index.relations.createRelations('User:u', 'owner', docs);
    await index.relations.deleteAllRelations({ subject: 'Folder:f' });
    await index.relations.deleteAllRelations({ subject: 'User:u' });
    await index.idle();
    const { extra, unbacked } = await compareAccess(index, [teamFolder], DEFINITIONS);
    expect({ extra, unbacked }).toEqual({ extra: [], unbacked: 0 });
    expect(await index.rows('ActorIndex')).toHaveLength(1);
  });

  // such as the change of a definition that another one was faster than
  it('leaves no access when another transaction is rolled back meanwhile', async () => {
    await create(member);
    const transaction = await index.adapter.beginTransaction();
    const removal = remove(member);
    // SQLite has a single writer, so there it waits for the transaction
    await Promise.race([removal, new Promise(r => setTimeout(r, 500))]);
    await index.adapter.rollbackTransaction(transaction);
    await removal;
    await isExact([]);
  });

  it('removes what an interrupted job left when the job runs again', async () => {
    await create(teamFolder);
    await create(folderDoc);
    await index.idle();
    const [row] = (await index.rows('ObjectIndex')).filter(
      ({ subject, inheritanceTree }) =>
        subject === 'Doc:d#read' && inheritanceTree.length === 2,
    );
    const { _id, createdAt, updatedAt, __v, ...copy } = row;
    // written by a run that ended before it saw that the first relation was deleted
    await index.adapter.models.ObjectIndex.create({
      ...copy,
      entity: 'Team:gone#member',
      entityId: 'gone',
      inheritanceTree: ['Team:gone#parent@Folder:f', tupleOf(folderDoc)],
    });
    await index.runAgain(folderDoc);
    const result = await compareAccess(index, [teamFolder, folderDoc], DEFINITIONS);
    expect(result).toMatchObject({ missing: [], extra: [], unbacked: 0 });
  });

  it('indexes a relation that an earlier call stored without indexing it', async () => {
    await create(member);
    await create(folderDoc);
    await index.settled();
    await storeOnly(teamFolder);
    await create(teamFolder);
    await index.settled();
    expect(await can('User:u', 'read', 'Doc:d')).toBe(true);
  });

  it('indexes relations that an earlier bulk call stored without indexing them', async () => {
    const docs = ['Doc:1', 'Doc:2'].map(doc => related('User:u', 'owner', doc));
    await create(docs[1]);
    await storeOnly(docs[0]);
    await expect(
      index.relations.createRelations('User:u', 'owner', ['Doc:1', 'Doc:2']),
    ).rejects.toThrow(/exist/);
    await index.settled();
    await isExact(docs);
  });

  it('leaves no job behind when nothing fails, but one for each removal', async () => {
    for (const relation of [member, teamFolder, folderDoc]) await create(relation);
    await index.relations.createRelations('Folder:f', 'folder', ['Doc:1', 'Doc:2']);
    expect(index.delayed()).toBe(0);
    await remove(folderDoc);
    await index.relations.deleteAllRelations({ subject: 'Folder:f' });
    await expect(remove(folderDoc)).rejects.toThrow(/not found/i);
    expect(index.delayed()).toBe(3);
  });

  // Its call got no answer, and the database makes it all the same.
  describe('indexes what is stored a moment after storing it failed', () => {
    const loseAnswer = async (
      call: () => Promise<unknown>,
      method: string,
      meanwhile: () => Promise<unknown> = async () => {},
    ) => {
      index.intercept(async (target, called, run) => {
        if (!['Relationship', 'ResourceDefinition'].includes(target)) return run();
        if (called !== method) return run();
        await meanwhile();
        throw new Error('connection lost');
      });
      await expect(call()).rejects.toThrow('connection lost');
      index.intercept(undefined);
    };

    it('for a relation', async () => {
      await loseAnswer(() => create(member), 'create');
      await storeOnly(member);
      await index.idle();
      await isExact([member]);
    });

    it('for some of several relations', async () => {
      const docs = ['Doc:1', 'Doc:2'].map(doc => related('User:u', 'owner', doc));
      await loseAnswer(
        () => index.relations.createRelations('User:u', 'owner', ['Doc:1', 'Doc:2']),
        'createMany',
        () => storeOnly(docs[0]),
      );
      // the first one needs no wait
      await index.settled();
      expect(await can('User:u', 'read', 'Doc:1')).toBe(true);
      await storeOnly(docs[1]);
      await index.idle();
      await isExact(docs);
    });

    it('for a definition', async () => {
      await create(member);
      await index.settled();
      const Team = {
        relations: DEFINITIONS.Team.relations,
        permissions: { ...DEFINITIONS.Team.permissions, read: ['owner', 'owner->read'] },
      };
      const definition = { name: 'Team', version: 1, ...structuredClone(Team) };
      await loseAnswer(
        () => index.resources.updateResourceDefinition({ name: 'Team' }, definition),
        'updateOne',
      );
      await index.adapter.models.ResourceDefinition.updateOne(
        { name: 'Team' },
        { ...structuredClone(Team), version: 1 },
      );
      await index.idle();
      expect(await can('User:u', 'read', 'Team:t')).toBe(false);
      await isExact([member], { ...DEFINITIONS, Team });
    });
  });

  it('indexes a relation at once when only the answer to storing it is lost', async () => {
    index.intercept(async (target, method, call) => {
      const result = await call();
      if (target !== 'Relationship' || method !== 'create') return result;
      throw new Error('connection lost');
    });
    await expect(create(member)).rejects.toThrow('connection lost');
    index.intercept(undefined);
    await index.settled();
    await isExact([member]);
  });

  // Where a call has stored something, and the instance stops or loses its connection.
  describe('when an instance stops', () => {
    /** What a job writes that checks its relations just before a removal is committed. */
    const lateRows = async () => {
      const rows = (await index.rows('ObjectIndex')).filter(row =>
        row.inheritanceTree.includes(tupleOf(teamFolder)),
      );
      expect(rows.length).toBeGreaterThan(0);
      return async () => {
        await index.adapter.models.ActorIndex.create(actorRow(teamFolder));
        await writeAgain(rows);
      };
    };
    const removed = (target: string, method: string) =>
      dbType === 'sqlite'
        ? target === 'Relationship' && method === 'deleteMany'
        : target === 'Transaction' && method === 'commit';

    beforeEach(async () => {
      for (const relation of [member, teamFolder, folderDoc]) await create(relation);
      await index.idle();
    });

    it('leaves no access after a relation is deleted', async () => {
      const writeLate = await lateRows();
      expect(await index.stopAt(() => remove(teamFolder), removed)).toBeDefined();
      await writeLate();
      expect(await can('User:u', 'read', 'Doc:d')).toBe(true);
      await index.idle();
      await isExact([member, folderDoc]);
    });

    // A run that lost its lock, or whose last attempt failed; an insert without an answer.
    it('cleans up what is written after a removal has finished', async () => {
      const writeLate = await lateRows();
      await remove(teamFolder);
      await writeLate();
      expect(await can('User:u', 'read', 'Doc:d')).toBe(true);
      await index.idle();
      await isExact([member, folderDoc]);
    });

    it('keeps a relation that is created again while a repeated removal stops', async () => {
      await remove(teamFolder);
      await index.idle();
      await index.stopAt(
        () => remove(teamFolder),
        (target, method) => target === 'ObjectIndex' && method === 'deleteMany',
        'after',
        () => create(teamFolder),
      );
      await index.idle();
      await isExact([member, teamFolder, folderDoc]);
    });

    it('cleans up when the relation is deleted again', async () => {
      const writeLate = await lateRows();
      await index.stopAt(() => remove(teamFolder), removed);
      await writeLate();
      await expect(remove(teamFolder)).rejects.toThrow(/not found/i);
      await isExact([member, folderDoc]);
    });

    // without transactions each write can be the last one of a call
    it.each<[string, () => Promise<unknown>]>([
      ['one relation', () => remove(teamFolder)],
      [
        'all of a resource',
        () => index.relations.deleteAllRelations({ subject: 'Team:t' }),
      ],
    ])('finishes a deletion that failed at any point: %s', async (_, call) => {
      const again = [related('User:v', 'member', 'Team:t'), folderDoc, member];
      await create(again[0]);
      for (const fault of ['before', 'after'] as const) {
        for (let step = 0, done = false; !done; step++) {
          await create(teamFolder).catch(() => {});
          await index.idle();
          let left = step;
          const failing = index.stopAt(
            call,
            (target, method) => !/^(get|find|count)/.test(method) && left-- === 0,
            fault,
          );
          await failing.catch(e => {
            if (!/did not get there/.test(e.message)) throw e;
            index.intercept(undefined);
            done = true;
          });
          // the jobs of the first call may never run
          await call().catch(e => expect(e.message).toMatch(/not found/i));
          await isExact(again);
        }
      }
    });

    it('leaves no access when a relation is deleted while it is created', async () => {
      const other = related('User:v', 'member', 'Team:t');
      let stopped = false;
      index.intercept(async (target, method, call) => {
        if (stopped) throw new Error('stopped');
        if (target !== 'ActorIndex' || method !== 'create') return call();
        await unstore(other);
        await call();
        stopped = true;
        throw new Error('stopped');
      });
      await create(other).catch(() => {});
      expect(stopped).toBe(true);
      index.intercept(undefined);
      await index.idle();
      await isExact([member, teamFolder, folderDoc]);
    });

    it.each(['before', 'after'] as const)(
      'indexes a relation that was stored, stopped %s the first row',
      async fault => {
        const other = related('User:v', 'member', 'Team:t');
        await index.stopAt(
          () => create(other),
          (target, method) => target === 'ActorIndex' && method === 'create',
          fault,
        );
        await index.idle();
        await isExact([member, teamFolder, folderDoc, other]);
      },
    );

    it('indexes relations that were stored in bulk', async () => {
      const docs = ['Doc:1', 'Doc:2'].map(doc => related('Folder:f', 'folder', doc));
      const call = () =>
        index.relations.createRelations(
          'Folder:f',
          'folder',
          docs.map(({ object }) => object),
        );
      const stored = (target: string, method: string) =>
        target === 'Relationship' && method === 'createMany';
      expect(await index.stopAt(call, stored, 'before')).toBeDefined();
      await index.idle();
      await isExact([member, teamFolder, folderDoc]);
      expect(await index.stopAt(call, stored)).toBeDefined();
      await index.idle();
      await isExact([member, teamFolder, folderDoc, ...docs]);
    });
  });

  it('succeeds when a relation is stored, and leaves a failed index to a job', async () => {
    let failed = false;
    index.intercept(async (target, method, call) => {
      if (target === 'ActorIndex' && method === 'create' && !failed) {
        failed = true;
        throw new Error('deadlock');
      }
      return call();
    });
    expect(await create(member)).toMatchObject({ computedTuple: tupleOf(member) });
    await index.settled();
    expect(failed).toBe(true);
    await isExact([member]);
  });

  it('keeps a relation that is created again while its removal cleans up', async () => {
    for (const relation of [member, teamFolder, folderDoc]) await create(relation);
    await index.idle();
    let again = false;
    let deleted = false;
    index.intercept(async (target, method, call) => {
      if (deleted && !again && target === 'ActorIndex' && method === 'deleteMany') {
        again = true;
        await create(teamFolder);
        await index.settled();
      }
      const result = await call();
      deleted ||=
        dbType === 'sqlite'
          ? target === 'Relationship' && method === 'deleteMany'
          : target === 'Transaction';
      return result;
    });
    await remove(teamFolder);
    await index.settled();
    expect(again).toBe(true);
    await isExact([member, teamFolder, folderDoc]);
  });

  it('does not delete the rows of several large folders at once', async () => {
    const folders = ['a', 'b', 'c'].map(id =>
      related('Team:t', 'parent', `Folder:${id}`),
    );
    for (const folder of folders) await create(folder);
    await index.idle();
    const rows = (await index.rows('ObjectIndex')).filter(
      row => row.inheritanceTree.length,
    );
    const copiesOf = (row: any) =>
      Array.from({ length: 2000 }, (_, i) => ({ ...row, subject: `Doc:${i}#read` }));
    for (const { object } of folders) {
      await writeAgain(copiesOf(rows.find(row => row.subject === `${object}#read`)));
    }
    const deleted: number[] = [];
    index.intercept(async (target, method, call) => {
      const result: any = await call();
      if (target === 'ObjectIndex' && method === 'deleteMany') {
        deleted.push(result.deletedCount);
      }
      return result;
    });
    await index.relations.deleteAllRelations({ subject: 'Team:t' });
    index.intercept(undefined);
    expect(Math.max(...deleted)).toBeGreaterThanOrEqual(2000);
    expect(Math.max(...deleted)).toBeLessThan(4000);
    await index.idle();
    await isExact([]);
  });

  it('keeps the rows of an object that got another relation during a removal', async () => {
    const other = related('User:v', 'member', 'Team:t');
    await create(member);
    // stored after the removal has counted the relations that are left
    index.intercept(async (target, method, call) => {
      if (target === 'Relationship' && method === 'deleteMany') await storeOnly(other);
      return call();
    });
    await remove(member);
    index.intercept(undefined);
    // the end of a creation that found the other rows in place
    await index.adapter.models.ActorIndex.create(actorRow(other));
    expect(await can('User:v', 'read', 'Team:t')).toBe(true);
  });

  it('checks the rows that another run left as well as its own', async () => {
    for (const relation of [teamFolder, folderDoc]) await create(relation);
    await index.idle();
    // deleted after the job has read it, by a call that stopped before cleaning up
    index.intercept(async (target, method, call) => {
      const result = await call();
      if (target === 'ObjectIndex' && method === 'findMany') await unstore(teamFolder);
      return result;
    });
    await index.run(folderDoc);
    index.intercept(undefined);
    const { unbacked } = await compareAccess(index, [folderDoc], DEFINITIONS);
    expect(unbacked).toBe(0);
  });

  it('indexes every one of more than 1000 children, and stops once it is useless', async () => {
    const docs = Array.from({ length: 1100 }, (_, i) =>
      related('Folder:f', 'folder', `Doc:${i}`),
    );
    await create(member);
    for (let i = 0; i < docs.length; i += 550) await storeOnly(...docs.slice(i, i + 550));
    await create(teamFolder);
    await index.settled();
    const throughFolder = async () =>
      (await index.rows('ObjectIndex')).filter(
        row => row.subjectType === 'Doc' && row.inheritanceTree.length === 2,
      );
    // read through member and owner, edit through owner
    expect(await throughFolder()).toHaveLength(3 * docs.length);

    await remove(teamFolder);
    expect(await throughFolder()).toHaveLength(0);
    await storeOnly(teamFolder);
    let deleted = false;
    let useless = 0;
    index.intercept(async (target, method, call, query) => {
      const walk = target === 'Relationship' && `${query}`.includes('"subject":');
      if (deleted && (method === 'createMany' || walk)) useless++;
      const result = await call();
      if (!deleted && target === 'ObjectIndex' && method === 'createMany') {
        await unstore(teamFolder);
        deleted = true;
      }
      return result;
    });
    await index.run(teamFolder);
    expect(deleted).toBe(true);
    expect(useless).toBe(0);
    expect(await throughFolder()).toHaveLength(0);
  });

  // A page ends in the second folder, and the rows of the third were stored first.
  it('indexes the children of several folders over several pages', async () => {
    const folders = ['Folder:c', 'Folder:b', 'Folder:a'];
    const docs = folders.flatMap(folder =>
      Array.from({ length: 600 }, (_, i) =>
        related(folder, 'folder', `Doc:${folder.slice(-1)}${i}`),
      ),
    );
    for (let i = 0; i < docs.length; i += 600) await storeOnly(...docs.slice(i, i + 600));
    await storeOnly(...folders.map(folder => related('Folder:f', 'parent', folder)));
    await create(teamFolder);
    await index.settled();
    const rows = await index.rows('ObjectIndex');
    const found = new Set(
      rows.filter(row => row.entity === 'Team:t#owner').map(({ subject }) => subject),
    );
    expect(docs.filter(({ object }) => !found.has(`${object}#edit`))).toEqual([]);
  });

  it('records the relations of a path from its origin on', async () => {
    const inner = related('Folder:f', 'parent', 'Folder:g');
    const innerDoc = related('Folder:g', 'folder', 'Doc:d');
    const chain = [teamFolder, inner, innerDoc];
    for (const order of [
      [0, 1, 2],
      [2, 1, 0],
      [1, 0, 2],
      [0, 2, 1],
    ]) {
      await index.reset(DEFINITIONS);
      for (const i of order) await create(chain[i]);
      await index.idle();
      const paths = (await inheritedBy('Doc:d#edit')).filter(
        ({ entity }) => entity === 'Team:t#owner',
      );
      expect(paths).toEqual([
        { entity: 'Team:t#owner', inheritanceTree: chain.map(tupleOf) },
      ]);
    }
  });

  // Files take the read permission of whatever is related to them, as in the storage module.
  describe('relations to any type', () => {
    const definitions: Definitions = {
      ...DEFINITIONS,
      Group: { relations: { member: ['User'] }, permissions: {} },
      File: {
        relations: { owner: ['*'], reader: ['*'] },
        permissions: { read: ['owner', 'reader', 'owner->read', 'reader->read'] },
      },
    };
    const groupFile = related('Group:g', 'reader', 'File:folder');
    const inner = related('File:folder', 'owner', 'File:f');
    const inGroup = related('User:u', 'member', 'Group:g');

    beforeEach(() => index.reset(definitions));

    it('does not read subjects that pass nothing on', async () => {
      const readers = Array.from({ length: 30 }, (_, i) =>
        related(`User:${i}`, 'reader', 'File:folder'),
      );
      const team = related('Team:t', 'reader', 'File:folder');
      for (const relation of [...readers, team, groupFile]) await create(relation);
      await index.settled();
      const read: string[] = [];
      index.intercept(async (target, method, call) => {
        const result = await call();
        if (target === 'Relationship' && method === 'findMany') {
          read.push(...(result as any[]).map(({ subject }) => subject).filter(s => s));
        }
        return result;
      });
      await create(inner);
      await index.settled();
      index.intercept(undefined);
      expect(new Set(read)).toEqual(new Set(['Team:t']));
      await isExact([...readers, team, groupFile, inner], definitions);
    });

    it('reads them once their type passes something on', async () => {
      for (const relation of [groupFile, inner, inGroup]) await create(relation);
      await index.settled();
      expect(await can('User:u', 'read', 'File:f')).toBe(false);
      const Group = {
        relations: { member: ['User'] },
        permissions: { read: ['member'] },
      };
      await index.resources.updateResourceDefinition(
        { name: 'Group' },
        { name: 'Group', version: 1, ...structuredClone(Group) },
      );
      await index.settled();
      expect(await can('User:u', 'read', 'File:f')).toBe(true);
      await isExact([groupFile, inner, inGroup], { ...definitions, Group });
    });

    it('reads them once their type is defined', async () => {
      const { Group, ...others } = definitions;
      await index.reset(others);
      await storeOnly(groupFile, inner, inGroup);
      const defined = { ...Group, permissions: { read: ['member'] } };
      await index.run(inner);
      await index.resources.createResource({
        ...structuredClone({ name: 'Group', version: 0, ...defined }),
      });
      await index.settled();
      expect(await can('User:u', 'read', 'File:f')).toBe(true);
    });
  });

  // `utf8mb4_general_ci`, which MariaDB and MySQL give the columns, finds both of them.
  it('indexes ids that differ only in case', async () => {
    const chain = [
      related('Folder:abc', 'parent', 'Folder:low'),
      related('Folder:ABC', 'parent', 'Folder:up'),
      related('Team:t', 'parent', 'Folder:root'),
      related('Folder:root', 'parent', 'Folder:abc'),
      related('Folder:low', 'folder', 'Doc:d'),
      member,
    ];
    for (const relation of chain) await create(relation);
    await index.settled();
    expect(await can('User:u', 'read', 'Folder:low')).toBe(true);
    expect(await can('User:u', 'read', 'Doc:d')).toBe(true);
    expect(await can('User:u', 'read', 'Folder:up')).toBe(false);
  });

  describe('ids with a : or #', () => {
    const [one, two] = ['Folder:k:1', 'Folder:k:2'];
    const chain = [
      related('User:a', 'member', 'Team:a'),
      related('User:b', 'member', 'Team:b#member'),
      related('Team:a', 'parent', one),
      related('Team:b#member', 'parent', two),
      related(one, 'folder', 'Doc:d:1'),
      related(two, 'folder', 'Doc:d:2'),
      related(two, 'folder', 'Doc:d#x@y'),
    ];
    const docsOf = (subject: string) =>
      index.permissions
        .findPermissions(subject, 'read', 'Doc', 0, 10)
        .then(({ resources }) => resources);
    const isRight = async () => {
      expect(await docsOf('User:a')).toEqual(['d:1']);
      expect(await docsOf('User:b')).toEqual(['d#x@y', 'd:2']);
      expect(await can('User:a', 'read', 'Doc:d:1')).toBe(true);
      expect(await can('User:a', 'read', 'Doc:d:2')).toBe(false);
      expect(await can('User:b', 'read', 'Doc:d:1')).toBe(false);
      await isExact(chain);
      // what the access lists of the database compare with the ids of documents
      for (const row of await index.rows('ObjectIndex')) {
        const { subjectType, subjectId, subjectPermission } = row;
        expect(`${subjectType}:${subjectId}#${subjectPermission}`).toBe(row.subject);
        expect(`${row.entityType}:${row.entityId}#${row.relation}`).toBe(row.entity);
      }
      for (const row of await index.rows('Relationship')) {
        expect(`${row.subjectType}:${row.subjectId}`).toBe(row.subject);
        expect(`${row.resourceType}:${row.resourceId}`).toBe(row.resource);
      }
    };

    it('are told apart', async () => {
      for (const relation of chain) await create(relation);
      await index.idle();
      await isRight();
      await index.permissions.grantPermission('User:c', 'read', 'Doc:d:3');
      expect(await docsOf('User:c')).toEqual(['d:3']);
      await remove(chain[2]);
      expect(await docsOf('User:a')).toEqual([]);
      expect(await docsOf('User:b')).toEqual(['d#x@y', 'd:2']);
    });

    // Versions up to 0.17.0-alpha.14 cut the ids, and passed the access of one on to the other.
    it('are told apart after a start with the data of an earlier version', async () => {
      for (const relation of chain) await create(relation);
      await index.permissions.grantPermission('User:c', 'read', 'Doc:d:3');
      await index.idle();
      const { models } = index.adapter;
      const cut = (id: string) => id.split(':')[0];
      for (const name of ['ObjectIndex', 'ActorIndex', 'Relationship', 'Permission']) {
        for (const row of await index.rows(name)) {
          const ids = ['subjectId', 'entityId', 'resourceId'].filter(id => row[id]);
          const columns = Object.fromEntries(ids.map(id => [id, cut(row[id])]));
          await models[name].updateOne({ _id: row._id }, columns);
        }
      }
      const rows = await index.rows('ObjectIndex');
      const [own] = rows.filter(
        ({ subject, entity }) => subject === 'Doc:d:2#read' && /^Team/.test(entity),
      );
      await writeAgain([
        // through the first folder and on through the second
        {
          ...own,
          ...{ entity: 'Team:a#member', entityId: 'a' },
          inheritanceTree: [tupleOf(chain[2]), tupleOf(chain[5])],
        },
        // the relation of the team that was read from its id
        { ...own, entity: 'Team:b#member', entityId: 'b' },
      ]);
      // these were taken for the second folder itself
      await models.ObjectIndex.deleteMany({ subject: 'Doc:d:1#read' });
      await create(related('User:x', 'member', 'Team:b'));
      expect(await can('User:a', 'read', 'Doc:d:2')).toBe(true);
      expect(await can('User:x', 'read', 'Doc:d:2')).toBe(true);
      await remove(related('User:x', 'member', 'Team:b'));

      index.loseRedis();
      await index.start();
      await index.idle();
      await isRight();
      expect((await index.rows('Permission'))[0].resourceId).toBe('d:3');
    });

    it('are not accepted when two relations would read the same', async () => {
      const id = 'Team:a#owner@Team:b';
      const calls = [
        () => create(related(id, 'owner', 'Team:c')),
        () => index.relations.createRelations(id, 'owner', ['Team:c']),
        () => index.permissions.grantPermission(id, 'read', 'Team:c'),
      ];
      for (const call of calls)
        await expect(call()).rejects.toThrow(/contain a relation/);
      expect(await index.rows('Relationship')).toEqual([]);

      // but one of an earlier version gives access until it is removed
      const stored = related(id, 'owner', 'Folder:c');
      await index.adapter.models.ResourceDefinition.updateOne(
        { name: 'Folder' },
        { permissions: { ...DEFINITIONS.Folder.permissions, list: ['owner'] } },
      );
      await storeOnly(stored);
      await create(stored);
      await index.start();
      await index.idle();
      expect(await can(id, 'list', 'Folder:c')).toBe(true);
      await remove(stored);
      expect(await can(id, 'list', 'Folder:c')).toBe(false);
    });
  });

  describe('a changed definition', () => {
    const Team = {
      relations: { member: ['User'], owner: ['User', 'Team'] },
      permissions: { read: ['owner'], edit: ['owner'], list: ['member'] },
    };
    const definitions = { ...DEFINITIONS, Team };
    const redefine = () =>
      index.resources.updateResourceDefinition(
        { name: 'Team' },
        { name: 'Team', version: 1, ...structuredClone(Team) },
      );
    const members = ['User:u', 'User:v', 'User:w'].map(user =>
      related(user, 'member', 'Team:t'),
    );

    beforeEach(async () => {
      for (const relation of members) await create(relation);
      await index.settled();
      expect(await can('User:u', 'read', 'Team:t')).toBe(true);
    });

    it('is the one that the jobs read', async () => {
      // every job there is runs before the definition is written
      index.intercept(async (target, method, call) => {
        if (target === 'ResourceDefinition' && method === 'updateOne') {
          index.intercept(undefined);
          await index.settled();
        }
        return call();
      });
      expect(await redefine()).toMatchObject({ status: 'processed' });
      await index.settled();
      expect(await can('User:u', 'read', 'Team:t')).toBe(false);
      await isExact(members, definitions);
      // the later check of all rows
      expect(index.delayed()).toBe(1);
    });

    it('does not come with rows of the old one by a relation created meanwhile', async () => {
      const other = related('User:u', 'member', 'Team:other');
      index.intercept(async (target, method, call) => {
        if (target === 'ObjectIndex' && method === 'createMany') {
          index.intercept(undefined);
          await redefine();
        }
        return call();
      });
      await create(other);
      await index.settled();
      expect(await can('User:u', 'read', 'Team:other')).toBe(false);
      await isExact([...members, other], definitions);
    });

    // Postgres sorts `Doc:10#read` between `Doc:1#` and `Doc:1#zzzz`.
    it('is compared with the rows of the object only, not of similar ids', async () => {
      for (const id of [10, 11, 100])
        await create(related('User:u', 'owner', `Doc:${id}`));
      const read: string[] = [];
      index.intercept(async (target, _, call, query) => {
        const result = await call();
        if (target === 'ObjectIndex' && String(query).includes('$gte')) {
          read.push(...(result as { subject: string }[]).map(({ subject }) => subject));
        }
        return result;
      });
      await create(related('User:u', 'owner', 'Doc:1'));
      index.intercept(undefined);
      expect(read.sort()).toEqual(['Doc:1#edit', 'Doc:1#read']);
    });

    // An insert that got no answer: the job has given up, and all rows have been checked.
    describe('loses the rows of the old one that are written late', () => {
      const Page = { relations: { owner: ['User'] }, permissions: { list: ['owner'] } };
      const relations = [
        related('User:u', 'member', 'Team:other'),
        related('User:u', 'owner', 'Page:p'),
      ];
      const oldRows = async () =>
        (await index.rows('ObjectIndex')).filter(
          ({ subject, entity }) =>
            (subject === 'Team:other#read' && entity === 'Team:other#member') ||
            // a permission that is gone, and that everyone had
            (subject === 'Page:p#read' && entity === '*'),
        );

      beforeEach(async () => {
        for (const relation of relations) await create(relation);
        const late = await oldRows();
        await redefine();
        await index.resources.updateResourceDefinition(
          { name: 'Page' },
          { name: 'Page', version: 1, ...structuredClone(Page) },
        );
        await index.settled();
        expect(await oldRows()).toEqual([]);
        await writeAgain(late);
        expect(await oldRows()).toHaveLength(2);
      });

      it('some time later', async () => {
        await index.idle();
        await isExact([...members, ...relations], { ...definitions, Page });
        expect(await oldRows()).toEqual([]);
      });

      it.each([
        [
          'when another relation is created',
          async () => {
            await create(related('User:x', 'member', 'Team:other'));
            await create(related('User:x', 'owner', 'Page:p'));
          },
        ],
        ['when the index is rebuilt without a wipe', () => index.rebuild(true)],
      ])('%s', async (_, next) => {
        await next();
        await index.settled();
        expect(await oldRows()).toEqual([]);
      });
    });

    it.each([
      ['fails', false],
      ['is not reached', true],
    ])('is indexed when the second step %s', async (_, stops) => {
      const second = (target: string, method: string) =>
        target === 'Relationship' && method === 'findMany';
      if (stops) {
        await index.stopAt(redefine, second, 'before');
      } else {
        let failed = false;
        index.intercept(async (target, method, call) => {
          if (failed || !second(target, method)) return call();
          failed = true;
          throw new Error('connection lost');
        });
        expect(await redefine()).toMatchObject({ status: 'processed' });
        await index.settled();
        expect(failed).toBe(true);
      }
      await index.idle();
      await isExact(members, definitions);
      expect(await redefine()).toMatchObject({ status: 'acknowledged' });
    });

    it.each(['before', 'after'] as const)(
      'is indexed if it was stored, when storing it fails %s it is',
      async fault => {
        index.intercept(async (target, method, call) => {
          if (target !== 'ResourceDefinition' || method !== 'updateOne') return call();
          if (fault === 'after') await call();
          throw new Error('connection lost');
        });
        await expect(redefine()).rejects.toThrow('connection lost');
        await index.idle();
        await isExact(members, fault === 'after' ? definitions : DEFINITIONS);
      },
    );

    it('can be given with PATCH', async () => {
      const [{ _id }] = (await index.rows('ResourceDefinition')).filter(
        ({ name }) => name === 'Team',
      );
      expect(
        await index.patchResource(_id, { ...structuredClone(Team), version: 1 }),
      ).toMatchObject({ status: 'processed' });
      await index.settled();
      await isExact(members, definitions);
      const rows = await index.rows('ResourceDefinition');
      expect(rows.find(row => row._id.toString() === _id.toString())).toMatchObject({
        ...{ name: 'Team', version: 1, permissions: Team.permissions },
      });
      expect(
        await index.patchResource(_id, { ...structuredClone(Team), version: 1 }),
      ).toMatchObject({ status: 'acknowledged' });
    });
  });

  describe('access that a changed definition no longer gives', () => {
    const chain = [member, teamFolder, folderDoc];
    const { Folder, Doc } = DEFINITIONS;
    const define = (
      name: string,
      permissions: Definitions[string]['permissions'],
      version = 1,
    ) =>
      index.resources.updateResourceDefinition(
        { name },
        structuredClone({
          ...{ name, version, permissions },
          relations: DEFINITIONS[name].relations,
        }),
      );
    /** As a version that does not check the rows, or an import into a stopped module. */
    const storeDefinition = (
      name: string,
      permissions: Definitions[string]['permissions'],
      version = 1,
    ) =>
      index.adapter.models.ResourceDefinition.updateOne(
        { name },
        structuredClone({ permissions, version }),
      );
    /** Compares the index with the definitions as they are stored now. */
    const isExactNow = async (relations: Relation[]) =>
      isExact(relations, await index.definitions());
    const createAll = async (relations = chain) => {
      for (const relation of relations) await create(relation);
      await index.settled();
    };
    /** Does something else just before the first of the calls that match is made. */
    const before = (
      [target, method]: [string, string],
      act: () => Promise<unknown>,
      matches: (query: string) => boolean = () => true,
    ) => {
      const seen = { reached: false };
      index.intercept(async (called, calledMethod, call, query) => {
        const text = typeof query === 'string' ? query : JSON.stringify(query);
        if (seen.reached || called !== target || calledMethod !== method) return call();
        if (!matches(text)) return call();
        seen.reached = true;
        await act();
        return call();
      });
      return seen;
    };
    /** Redis does not answer until `back` is called. */
    const loseRedis = (from: (target: string, method: string) => boolean) => {
      let back = () => {};
      const answers = new Promise<void>(done => (back = done));
      let away = false;
      index.intercept(async (target, method, call) => {
        if (away && ['Queue', 'State'].includes(target)) await answers;
        const result = await call();
        away ||= from(target, method);
        return result;
      });
      return back;
    };
    const until = async (condition: () => Promise<boolean>) => {
      for (let tries = 0; !(await condition()); tries++) {
        if (tries === 200) throw new Error('It did not happen');
        await new Promise(r => setTimeout(r, 20));
      }
    };
    const guestsOnly = { ...Folder.permissions, read: ['guest'] };

    it('goes where it was inherited through the type', async () => {
      await createAll();
      await define('Folder', guestsOnly);
      await index.settled();
      expect(await can('User:u', 'read', 'Doc:d')).toBe(false);
      await isExactNow(chain);
      expect(index.delayed()).toBe(1);
    });

    it('goes where everyone had it, at every level', async () => {
      const Note = { relations: { doc: ['Doc'] }, permissions: { read: ['doc->read'] } };
      await index.reset({ ...DEFINITIONS, Note });
      const relations = [
        related('Page:p', 'folder', 'Doc:d'),
        related('Doc:d', 'doc', 'Note:n'),
      ];
      await createAll(relations);
      expect(await can('User:other', 'read', 'Note:n')).toBe(true);
      await define('Page', { read: ['owner'] });
      await index.settled();
      expect(await can('User:other', 'read', 'Note:n')).toBe(false);
      await isExactNow(relations);
    });

    it.each([
      ['checks its rows', false],
      ['stops after writing them', true],
    ])('goes when a job writes it during the change and %s', async (_, stops) => {
      await createAll([member, folderDoc]);
      const inherited = (query: unknown) =>
        JSON.stringify(query).includes('Team:t#parent');
      let held = false;
      index.intercept(async (target, method, call, query) => {
        if (held || method !== 'createMany' || !inherited(query)) return call();
        held = target === 'ObjectIndex';
        await index.elsewhere(() => define('Folder', guestsOnly));
        const result = await call();
        if (stops) throw new Error('stopped');
        return result;
      });
      await create(teamFolder);
      await index.settled();
      expect(held).toBe(true);
      // not left to the later check
      expect(index.delayed()).toBe(1);
      await isExactNow(chain);
    });

    describe('when two versions are stored at once', () => {
      const readers = { ...Folder.permissions, read: ['guest', 'parent->read'] };

      it.each([
        ['the older', 1, 2, ['ignored', 'processed']],
        ['the newer', 2, 1, ['processed', 'processed']],
      ])('keeps the newer one if %s is stored last', async (_, late, early, statuses) => {
        await createAll();
        const permissionsOf = (version: number) => (version === 2 ? guestsOnly : readers);
        let other: unknown;
        before(['ResourceDefinition', 'updateOne'], async () => {
          other = await index.elsewhere(() =>
            define('Folder', permissionsOf(early), early),
          );
        });
        expect(await define('Folder', permissionsOf(late), late)).toMatchObject({
          status: statuses[0],
        });
        expect(other).toMatchObject({ status: statuses[1] });
        await index.settled();
        expect((await index.definitions()).Folder.permissions).toEqual(guestsOnly);
        await isExactNow(chain);
      });

      // SQL databases have a default
      (dbType === 'mongodb' ? it : it.skip)(
        'replaces one without a version',
        async () => {
          await createAll();
          const { model } = index.adapter.models.ResourceDefinition as any;
          await model.collection.updateOne(
            { name: 'Folder' },
            { $unset: { version: '' } },
          );
          expect(await define('Folder', guestsOnly, 0)).toMatchObject({
            status: 'processed',
          });
          await index.settled();
          await isExactNow(chain);
        },
      );
    });

    describe('goes with a type that is deleted', () => {
      const { Folder: _folder, ...others } = DEFINITIONS;
      const defineAgain = () =>
        index.resources.createResource(structuredClone({ name: 'Folder', ...Folder }));
      beforeEach(() => createAll());

      it('together with its relations, also those created until then', async () => {
        const guest = related('User:g', 'guest', 'Folder:f');
        const seen = before(['ResourceDefinition', 'deleteOne'], () =>
          index.elsewhere(() => create(guest)),
        );
        await index.resources.deleteResource('Folder');
        expect(seen.reached).toBe(true);
        await isExact([member], others);
        expect(await index.relationsLeft()).toEqual([member]);
      });

      it('without looking for the relations of rows that no definition gives', async () => {
        const calls: string[] = [];
        index.intercept(async (target, method, call) => {
          calls.push(`${target}.${method}`);
          return call();
        });
        await index.resources.deleteResource('Folder');
        const pass = calls.slice(calls.indexOf('ObjectIndex.findMany'));
        expect(pass).toContain('ObjectIndex.deleteMany');
        expect(pass).not.toContain('Relationship.findMany');
      });

      // Without its job: the call can be repeated, or has nothing left that a new
      // definition would give back.
      it.each([
        ['Redis loses its data', false],
        ['Redis was away before', true],
      ])('wherever the call stops while %s, once it is repeated', async (_, away) => {
        for (let last = 1, stops = true; stops; last++) {
          await index.reset(DEFINITIONS);
          await createAll();
          await index.start();
          await index.settled();
          let calls = 0;
          const error = await index
            .stopAt(
              () => index.resources.deleteResource('Folder'),
              target => {
                if (away && target === 'Queue') throw new Error('connection lost');
                return ++calls === last;
              },
            )
            .catch(e => e as Error);
          stops = error?.message !== 'The call did not get there';
          if (!away) index.loseRedis();
          await index.start();
          await index.settled();
          await index.resources.deleteResource('Folder').catch(e => {
            expect(e.message).toContain('Resource definition not found');
          });
          await defineAgain();
          const left = await index.relationsLeft();
          expect([last, left]).toEqual([last, [member]]);
          await create(folderDoc);
          await index.settled();
          await isExact([member, folderDoc]);
        }
      });

      it('also for a relation that is just being created', async () => {
        const guest = related('User:g', 'guest', 'Folder:f');
        before(['Relationship', 'create'], () =>
          index.elsewhere(() => index.resources.deleteResource('Folder')),
        );
        await create(guest);
        await index.idle();
        expect(await index.relationsLeft()).toEqual([member]);
        await isExact([member], others);
      });

      it.each([
        ['ObjectIndex', 'findMany'],
        ['ActorIndex', 'findMany'],
      ])('and is defined again before %s.%s', async (target, method) => {
        const guest = related('User:g', 'guest', 'Folder:f');
        const seen = before([target, method], () =>
          index.elsewhere(async () => {
            await defineAgain();
            await create(guest);
          }),
        );
        await index.resources.deleteResource('Folder');
        await index.settled();
        expect(seen.reached).toBe(true);
        await isExact([member, guest]);
      });

      it.each([
        ['ResourceDefinition', 'deleteOne', false],
        ['Relationship', 'deleteMany', false],
        ['ResourceDefinition', 'deleteOne', true],
        ['Relationship', 'deleteMany', true],
      ])(
        'when the call stops after %s.%s (defined again: %s)',
        async (target, method, again) => {
          await index.stopAt(
            () => index.resources.deleteResource('Folder'),
            (called, calledMethod) => called === target && calledMethod === method,
          );
          if (again) await defineAgain();
          await index.idle();
          await isExactNow(await index.relationsLeft());
        },
      );

      it('when a step of it fails', async () => {
        let failed = false;
        index.intercept(async (target, method, call) => {
          if (failed || target !== 'ObjectIndex' || method !== 'deleteMany')
            return call();
          failed = true;
          throw new Error('connection lost');
        });
        await index.resources.deleteResource('Folder');
        await index.settled();
        expect(failed).toBe(true);
        await isExact([member], others);
      });

      it('while Redis is away', async () => {
        const back = loseRedis(target => target === 'ResourceDefinition');
        await index.resources.deleteResource('Folder');
        await isExact([member], others);
        back();
        await index.idle();
        await isExact([member], others);
      });
    });

    it('is not taken away for a moment where it stays', async () => {
      await createAll();
      const lost: string[] = [];
      index.intercept(async (target, method, call) => {
        const result = await call();
        if (['ObjectIndex', 'ActorIndex'].includes(target) && method !== 'findMany') {
          const { missing } = await compareAccess(index, chain, DEFINITIONS);
          lost.push(...missing);
        }
        return result;
      });
      await define('Folder', { ...Folder.permissions, read: ['parent->read', 'guest'] });
      await index.idle();
      expect(lost).toEqual([]);
      index.intercept(undefined);
      await isExactNow(chain);
    });

    describe('left behind by an earlier version', () => {
      const publicPage = related('User:u', 'owner', 'Page:p');

      beforeEach(async () => {
        await createAll([...chain, publicPage]);
        await remove(publicPage);
        await index.idle();
        await index.start();
        await index.settled();
        await storeDefinition('Folder', guestsOnly);
        expect(await can('User:u', 'read', 'Doc:d')).toBe(true);
      });

      it.each([
        ['a start', () => index.start()],
        ['a rebuild without a wipe', () => index.rebuild(true)],
      ])('goes with %s, and public access stays', async (_, clean) => {
        await clean();
        await index.settled();
        expect(await can('User:u', 'read', 'Doc:d')).toBe(false);
        expect(await can('User:other', 'read', 'Page:p')).toBe(true);
        await isExactNow(chain);
      });

      it('goes with a start after Redis has lost everything', async () => {
        await storeDefinition('Folder', Folder.permissions);
        await index.stopAt(
          () => define('Folder', guestsOnly, 2),
          (target, method) => target === 'ResourceDefinition' && method === 'updateOne',
        );
        index.loseRedis();
        expect(await can('User:u', 'read', 'Doc:d')).toBe(true);
        await index.start();
        await index.settled();
        await isExactNow(chain);
      });
    });

    describe('left behind by relations that are gone', () => {
      const guest = related('User:g', 'guest', 'Folder:f');
      const goneWithoutTrace = async (gone: Relation[]) => {
        for (const relation of gone) await unstore(relation);
        index.loseRedis();
      };
      beforeEach(() => createAll([...chain, guest]));

      it.each<[string, Relation[], () => Promise<unknown>]>([
        ['a start, one to a user', [member], () => index.start()],
        // as 0.17.0-alpha.14 leaves them when it fails to delete a type
        ['a start, all of a type', [teamFolder, folderDoc, guest], () => index.start()],
        ['a rebuild without a wipe', [member, teamFolder], () => index.rebuild(true)],
      ])('goes with %s', async (_, gone, clean) => {
        await goneWithoutTrace(gone);
        await clean();
        await index.settled();
        await isExactNow([...chain, guest].filter(relation => !gone.includes(relation)));
      });

      it('goes with a start, also after another instance checked the rows', async () => {
        await goneWithoutTrace([member]);
        await define('Page', { read: ['owner'] });
        await index.settled();
        await index.start();
        await index.settled();
        await isExactNow([teamFolder, folderDoc, guest]);
      });

      it('goes with a start, and an object without relations gets no rows', async () => {
        await index.adapter.models.ObjectIndex.deleteMany({
          subject: { $in: ['Doc:d#read', 'Doc:d#edit'] },
          inheritanceTree: [],
        });
        await goneWithoutTrace([folderDoc]);
        await index.start();
        await index.settled();
        const rows = await index.rows('ObjectIndex');
        expect(rows.filter(({ subject }) => subject.startsWith('Doc:d'))).toEqual([]);
      });

      describe('beside another way to the same access that was never indexed', () => {
        const others = [
          related('Team:t', 'parent', 'Folder:other'),
          related('Folder:other', 'folder', 'Doc:d'),
        ];
        const left = [member, teamFolder, guest, ...others];
        /** Leaves the rows of a relation that is gone as the only ones that give it. */
        const onlyOldWay = async () => {
          const second = (await index.rows('ObjectIndex')).filter(({ inheritanceTree }) =>
            inheritanceTree.includes(tupleOf(others[1])),
          );
          expect(second.length).toBeGreaterThan(0);
          await index.adapter.models.ObjectIndex.deleteMany({
            _id: { $in: second.map(({ _id }) => _id) },
          });
          await goneWithoutTrace([folderDoc]);
          expect(await can('User:u', 'read', 'Doc:d')).toBe(true);
        };
        /** The access to it that is missing at any time while a start checks the rows. */
        const lostDuringStart = async (relations: Relation[], object = 'Doc:d') => {
          const definitions = await index.definitions();
          const lost = new Set<string>();
          index.intercept(async (target, method, call) => {
            const result = await call();
            if (target === 'ObjectIndex' && method !== 'findMany') {
              const { missing } = await compareAccess(index, relations, definitions);
              missing.filter(access => access.includes(object)).forEach(a => lost.add(a));
            }
            return result;
          });
          await index.start();
          await index.settled().catch(e => {
            // the job of a relation that is given up
            if (!`${e}`.includes('too many ways')) throw e;
          });
          index.intercept(undefined);
          return [...lost];
        };
        // 0.16 stored one row for all ways to the same access.
        beforeEach(() => createAll(others));

        it('goes, and the access is not interrupted', async () => {
          await onlyOldWay();
          expect(await lostDuringStart(left)).toEqual([]);
          await isExactNow(left);
        });

        it.each(['before', 'after'] as const)(
          'goes, and the access stays wherever one call fails %s it is made',
          async fault => {
            for (let last = 1, failed = true; failed; last++) {
              await index.reset(DEFINITIONS);
              await createAll([...chain, guest, ...others]);
              await onlyOldWay();
              let calls = 0;
              failed = false;
              index.intercept(async (_, __, call) => {
                if (++calls !== last) return call();
                failed = true;
                if (fault === 'after') await call();
                throw new Error('connection lost');
              });
              await index.start().catch(() => {});
              await index.settled();
              index.intercept(undefined);
              await index.start();
              await index.settled();
              expect([last, await can('User:u', 'read', 'Doc:d')]).toEqual([last, true]);
              await isExactNow(left);
            }
          },
          60_000,
        );

        it('goes, also where a relation has a type that is not defined', async () => {
          await storeOnly(related('Gone:g', 'folder', 'Doc:d'));
          await onlyOldWay();
          await index.start();
          await index.settled();
          expect(await can('User:u', 'read', 'Doc:d')).toBe(true);
          const rows = await index.rows('ObjectIndex');
          expect(
            rows.filter(row => row.inheritanceTree.includes(tupleOf(folderDoc))),
          ).toEqual([]);
        });

        it('goes, also where there are too many ways to an object', async () => {
          await onlyOldWay();
          const otherDoc = related('Folder:other', 'folder', 'Doc:e');
          await createAll([otherDoc]);
          const [row] = (await index.rows('ObjectIndex')).filter(
            ({ subject, inheritanceTree }) =>
              subject === 'Doc:e#read' && inheritanceTree.includes(tupleOf(otherDoc)),
          );
          const oldWay = related('Folder:f', 'folder', 'Doc:e');
          await index.adapter.models.ObjectIndex.deleteMany({ _id: row._id });
          await writeAgain([
            { ...row, inheritanceTree: [tupleOf(teamFolder), tupleOf(oldWay)] },
          ]);
          // folders in pairs, each in both of the pair above
          const ladder = Array.from({ length: 15 }, (_, i) =>
            ['a', 'b'].flatMap(above =>
              ['a', 'b'].map(below =>
                related(`Folder:${i}${above}`, 'parent', `Folder:${i + 1}${below}`),
              ),
            ),
          ).flat();
          await storeOnly(
            ...ladder,
            related('Team:t', 'parent', 'Folder:0a'),
            related('Folder:15a', 'folder', 'Doc:d'),
          );
          expect(await lostDuringStart([...left, otherDoc], 'Doc:e')).toEqual([]);
          expect(await can('User:u', 'read', 'Doc:e')).toBe(true);
          const old = (await index.rows('ObjectIndex')).filter(({ inheritanceTree }) =>
            [folderDoc, oldWay].some(way => inheritanceTree.includes(tupleOf(way))),
          );
          expect(old).toEqual([]);
          index.loseRedis();
        });

        it('goes, but not what is public by a definition', async () => {
          const pageDoc = related('Page:p', 'folder', 'Doc:d');
          await storeDefinition('Doc', {
            ...Doc.permissions,
            read: ['*', 'folder->read'],
          });
          await createAll([pageDoc]);
          // one row for all ways to public access, too
          await index.adapter.models.ObjectIndex.deleteMany({
            subject: 'Doc:d#read',
            entity: '*',
            inheritanceTree: [],
          });
          await goneWithoutTrace([pageDoc]);
          expect(await can('User:x', 'read', 'Doc:d')).toBe(true);
          expect(await lostDuringStart([...chain, guest, ...others])).toEqual([]);
          await isExactNow([...chain, guest, ...others]);
        });
      });

      it('goes where the ids differ only in case, but not what the relation gives', async () => {
        if (!['mariadb', 'mysql'].includes(dbType)) return;
        const { subjectId, ...row } = actorRow(member);
        await index.adapter.models.ActorIndex.deleteMany({ subject: member.subject });
        await index.adapter.models.ActorIndex.create({
          ...row,
          ...{ subject: 'User:U', subjectId: 'U' },
        });
        expect(await can('User:u', 'read', 'Doc:d')).toBe(true);
        index.loseRedis();
        await index.start();
        await index.settled();
        expect(await can('User:u', 'read', 'Doc:d')).toBe(true);
        await isExactNow([...chain, guest]);
      });
    });

    // The rows were deleted when the jobs of the newer definition had found them in place.
    describe('comes back when it is given again while its rows are deleted', () => {
      const deletion = (target: string, method: string) =>
        target === 'ObjectIndex' && method === 'deleteMany';
      const less = { read: ['guest'], edit: ['parent->edit'], list: ['parent->read'] };
      const again: [string, () => Promise<unknown>][] = [
        ['the same type', () => define('Folder', Folder.permissions, 2)],
        [
          'another type',
          () => define('Doc', { ...Doc.permissions, read: ['owner', 'folder->list'] }),
        ],
      ];
      beforeEach(() => createAll());

      it.each(again)('by %s', async (_, give) => {
        const seen = before(['ObjectIndex', 'deleteMany'], () => index.elsewhere(give));
        await define('Folder', less);
        await index.settled();
        expect(seen.reached).toBe(true);
        expect(await can('User:u', 'read', 'Doc:d')).toBe(true);
        await isExactNow(chain);
      });

      it.each(again)('by %s, and the instance stops', async (_, give) => {
        await index.stopAt(() => define('Folder', less), deletion, 'after', give);
        await index.idle();
        expect(await can('User:u', 'read', 'Doc:d')).toBe(true);
        await isExactNow(chain);
      });

      it.each(again)(
        'by %s, and the answer to deleting them is lost',
        async (_, give) => {
          let lost = false;
          index.intercept(async (target, method, call) => {
            if (lost || !deletion(target, method)) return call();
            lost = true;
            await index.elsewhere(give);
            await call();
            throw new Error('connection lost');
          });
          await define('Folder', less);
          await index.settled();
          expect(lost).toBe(true);
          await isExactNow(chain);
        },
      );

      // The job behind the call restores them, so it must not be over before the deletion.
      it.each(again)('by %s, and indexing fails before that', async (_, give) => {
        const signal = () => {
          let send = () => {};
          return { sent: new Promise<void>(done => (send = done)), send: () => send() };
        };
        const [held, given, started] = [signal(), signal(), signal()];
        let reached = false;
        index.intercept(async (target, method, call) => {
          if (reached && target === 'Queue' && method === 'promote') {
            await given.sent;
            return call().finally(started.send);
          }
          if (reached) return call();
          if (deletion(target, method)) {
            reached = true;
            held.send();
            await index.elsewhere(async () => {
              await give();
              given.send();
              // it starts now if it does not wait for the deletion
              await Promise.race([started.sent, new Promise(r => setTimeout(r, 100))]);
            });
            await call();
            throw new Error('connection lost');
          }
          if (target !== 'Relationship' || method !== 'findMany') return call();
          await held.sent;
          throw new Error('connection lost');
        });
        await define('Folder', less);
        await index.settled();
        expect(reached).toBe(true);
        await isExactNow(chain);
      });

      // The rows that a check deletes need not have to do with what it was started for.
      it.each<[string, () => Promise<unknown>]>([
        ['a change of another type', () => define('Page', { read: ['owner'] })],
        ['a start', () => index.start()],
      ])('and the check after %s fails', async (_, check) => {
        await storeDefinition('Folder', less);
        let failed = false;
        index.intercept(async (target, method, call) => {
          if (failed || !deletion(target, method)) return call();
          failed = true;
          await index.elsewhere(() => define('Folder', Folder.permissions, 2));
          await call();
          throw new Error('connection lost');
        });
        await check();
        await index.settled();
        expect(failed).toBe(true);
        expect(await can('User:u', 'read', 'Doc:d')).toBe(true);
        await isExactNow(chain);
      });

      it('to an object without relations', async () => {
        const owner = related('User:u', 'owner', 'Page:p');
        await createAll([owner]);
        await remove(owner);
        await index.idle();
        const seen = before(['ObjectIndex', 'deleteMany'], () =>
          index.elsewhere(() => define('Page', { read: ['*'] }, 2)),
        );
        await define('Page', { read: ['owner'] });
        await index.settled();
        expect(seen.reached).toBe(true);
        expect(await can('User:other', 'read', 'Page:p')).toBe(true);
      });

      it('while a relation is created', async () => {
        const owner = related('User:o', 'owner', 'Doc:d');
        await create(owner);
        await index.settled();
        await storeDefinition('Doc', { ...Doc.permissions, read: ['folder->read'] });
        const seen = before(['ObjectIndex', 'deleteMany'], () =>
          index.elsewhere(() => define('Doc', Doc.permissions, 2)),
        );
        const other = related('User:x', 'owner', 'Doc:d');
        await create(other);
        await index.settled();
        expect(seen.reached).toBe(true);
        await isExactNow([...chain, owner, other]);
      });
    });

    it('goes while Redis is away', async () => {
      await createAll();
      const back = loseRedis(
        (target, method) => target === 'ResourceDefinition' && method === 'updateOne',
      );
      const defined = define('Folder', guestsOnly);
      await until(async () => {
        const rows = await inheritedBy('Doc:d#read');
        return !rows.some(({ entity }) => entity === 'Team:t#member');
      });
      back();
      await defined;
      await index.idle();
      await isExactNow(chain);
    });

    // Others may still be writing rows then.
    it('is looked for some time later, also when a job did the work of the call', async () => {
      await createAll();
      await index.stopAt(
        () => define('Folder', guestsOnly),
        (target, method) => target === 'ResourceDefinition' && method === 'updateOne',
      );
      const added: string[][] = [];
      index.intercept(async (target, method, call, query) => {
        if (target === 'Queue' && method === 'add')
          added.push(Object.keys(query as object));
        return call();
      });
      await index.idle();
      expect(added).toContainEqual(['versions']);
    });

    it('is looked for once for all who ask meanwhile', async () => {
      await createAll();
      let passes = 0;
      let others: Promise<unknown> | undefined;
      index.intercept(async (target, method, call, query) => {
        if (target === 'ObjectIndex' && query === '{}') {
          passes++;
          others ??= Promise.all(
            Array.from({ length: 10 }, () => index.index.checkRows()),
          );
        }
        return call();
      });
      await index.index.checkRows();
      await others;
      expect(passes).toBe(2);
    });

    it('is not looked for without a change', async () => {
      await createAll();
      await index.start();
      await define('Folder', guestsOnly);
      await index.idle();
      const calls: string[] = [];
      index.intercept(async (target, method, call) => {
        calls.push(`${target}.${method}`);
        return call();
      });
      expect(await define('Folder', guestsOnly)).toMatchObject({
        status: 'acknowledged',
      });
      expect(await define('Folder', Folder.permissions, 0)).toMatchObject({
        status: 'ignored',
      });
      expect(calls).toEqual(['ResourceDefinition.findOne', 'ResourceDefinition.findOne']);
      calls.length = 0;
      await index.start();
      expect(calls).toEqual(['State.getKey', 'ResourceDefinition.findMany']);
    });

    // Their replacements may not be there yet, so an administrator removes them.
    it('is not looked for in rows without the start of their path', async () => {
      await createAll();
      const [row] = (await index.rows('ObjectIndex')).filter(
        ({ subject, entity }) => subject === 'Doc:d#read' && entity === 'Team:t#member',
      );
      await writeAgain([
        { ...row, inheritanceTree: [tupleOf(folderDoc)] },
        { ...row, entity: 'Folder:f->read', inheritanceTree: [tupleOf(folderDoc)] },
      ]);
      await define('Folder', guestsOnly);
      await index.idle();
      const left = await inheritedBy('Doc:d#read');
      expect(left.map(({ entity }) => entity).sort()).toEqual([
        'Folder:f#guest',
        'Folder:f->read',
        'Team:t#member',
      ]);
    });

    it('goes when an import replaces the definition, which costs nothing if it is the same', async () => {
      await createAll();
      const imported = { name: 'Folder', ...Folder, permissions: guestsOnly, version: 0 };
      const importIt = () =>
        index.resources.importDefinition(structuredClone(imported) as any);
      // what tells an import from the definition before it, as it keeps the version
      const storedAt = async () =>
        (await index.rows('ResourceDefinition')).find(({ name }) => name === 'Folder')
          .updatedAt;
      const before = await storedAt();
      // MariaDB stores seconds
      await new Promise(r => setTimeout(r, 1000));
      expect(await importIt()).toBe(true);
      await index.settled();
      expect(await storedAt()).not.toEqual(before);
      await isExactNow(chain);
      const calls: string[] = [];
      index.intercept(async (target, method, call) => {
        calls.push(`${target}.${method}`);
        return call();
      });
      expect(await importIt()).toBe(true);
      expect(calls).toEqual(['ResourceDefinition.findOne']);
    });

    it('goes, and what is new comes, when an import stops after storing it', async () => {
      await createAll();
      const permissions = { read: ['guest'], edit: ['parent->read'] };
      await index.stopAt(
        () =>
          index.resources.importDefinition({
            name: 'Folder',
            ...Folder,
            permissions,
          } as any),
        (target, method) => target === 'ResourceDefinition' && method === 'updateOne',
      );
      await index.idle();
      await isExactNow(chain);
    });
  });

  // As 0.16 leaves it: a row that only records what a permission inherits from.
  it('repairs an index of an earlier version, and takes no helper row for access', async () => {
    for (const relation of [member, folderDoc]) await create(relation);
    await index.idle();
    const helper = {
      ...{ subject: 'Doc:d#read', subjectId: 'd', subjectType: 'Doc' },
      ...{ subjectPermission: 'read', entity: 'Folder:f->read', entityId: 'f' },
      ...{ entityType: 'Folder', entityPermission: 'read', relation: '->read' },
      inheritanceTree: [tupleOf(folderDoc)],
    };
    await index.adapter.models.ObjectIndex.create(helper);
    await create(teamFolder);
    await index.idle();
    // the access that 0.17.0-alpha.14 misses
    await index.adapter.models.ObjectIndex.deleteMany({ subject: 'Doc:d#read' });
    await index.adapter.models.ObjectIndex.create(helper);
    expect(await can('User:u', 'read', 'Doc:d')).toBe(false);

    await index.rebuild(true);
    await index.idle();
    const chain = [member, teamFolder, folderDoc];
    const result = await compareAccess(index, chain, DEFINITIONS);
    expect(result).toMatchObject({ missing: [], extra: [], unbacked: 0 });
    expect(await can('User:other', 'read', 'Doc:d')).toBe(false);

    await remove(folderDoc);
    const left = await index.rows('ObjectIndex');
    expect(left.filter(({ subject }) => subject === 'Doc:d#read')).toEqual([
      expect.objectContaining({ entity: 'Doc:d#owner' }),
    ]);
  });

  it('passes on what is public where an earlier version did not', async () => {
    const pageDoc = related('Page:p', 'folder', 'Doc:d');
    await create(pageDoc);
    await index.idle();
    // as 0.17.0-alpha.14 stores it when the page has no relations itself
    await index.adapter.models.ObjectIndex.updateMany(
      { subject: 'Doc:d#read', entity: '*' },
      { entity: 'Page:p#*', entityId: 'p', entityType: 'Page' },
    );
    expect(await can('User:x', 'read', 'Doc:d')).toBe(false);
    index.loseRedis();
    await index.start();
    await index.idle();
    expect(await can('User:x', 'read', 'Doc:d')).toBe(true);
    await isExact([pageDoc]);
    const rows = await index.rows('ObjectIndex');
    expect(rows.filter(({ entity }) => entity === 'Page:p#*')).toEqual([]);
  });

  it('keeps public access to resources without relations after a wipe', async () => {
    const owner = related('User:u', 'owner', 'Page:p');
    await create(owner);
    await create(related('User:u', 'owner', 'Doc:d'));
    await remove(owner);
    await index.idle();
    // as a definition that gave it left it
    const [row] = (await index.rows('ObjectIndex')).filter(r => r.entity === '*');
    const { _id, createdAt, updatedAt, ...rest } = row as any;
    await index.adapter.models.ObjectIndex.create({
      ...rest,
      subject: 'Doc:d#read',
      subjectId: 'd',
      subjectType: 'Doc',
    });
    expect(await can('User:x', 'read', 'Page:p')).toBe(true);
    expect(await can('User:x', 'read', 'Doc:d')).toBe(true);
    await index.rebuild(false);
    await index.idle();
    expect(await can('User:x', 'read', 'Page:p')).toBe(true);
    expect(await can('User:x', 'read', 'Doc:d')).toBe(false);
    expect(await can('User:u', 'read', 'Doc:d')).toBe(true);
  });

  describe('random relations', () => {
    const scenarios: [string, ScenarioOptions][] = [
      ['created one by one', { create: 'one by one' }],
      ['created in bulk', { create: 'bulk' }],
      ['created in parallel', { create: 'parallel' }],
      ['created and deleted one by one', { create: 'one by one', remove: true }],
      ['created and deleted in bulk', { create: 'bulk', remove: true }],
      ['created and deleted in parallel', { create: 'parallel', remove: true }],
      ['rebuilt without a wipe', { create: 'parallel', rebuild: 'soft' }],
      ['rebuilt after a wipe', { create: 'bulk', rebuild: 'hard' }],
      [
        'rebuilt after a wipe while some are deleted',
        { create: 'parallel', remove: true, rebuild: 'hard' },
      ],
      [
        'created and deleted while definitions change',
        { create: 'parallel', remove: true, define: 'changes' },
      ],
      [
        'created in bulk while definitions change',
        { create: 'bulk', rebuild: 'soft', define: 'changes' },
      ],
      [
        'created and deleted while types are deleted',
        { create: 'parallel', remove: true, define: 'deletions' },
      ],
    ];

    it.each(scenarios)(
      'gives exactly the expected access when %s',
      async (_, options) => {
        let checked = 0;
        for (let seed = firstSeed; seed <= lastSeed; seed++) {
          const random = seededRandom(seed);
          const definitions = randomDefinitions(random);
          const relations = randomRelations(random, definitions, 6 + random.int(10));
          await index.reset(definitions);
          // every other scenario also loses connections, so that jobs and calls are repeated
          const failure = seed % 2 ? 0 : 0.02;
          index.disturb({ random, delay: 0.4, failure });
          const kept = await runScenario(index, random, relations, options, definitions);
          index.disturb(undefined);
          // the relations of a type go with it
          const left =
            options.define === 'deletions'
              ? await index.relationsLeft(failure > 0)
              : kept;
          const result = await compareAccess(index, left, await index.definitions());
          const { missing, extra, unbacked, total } = result;
          expect({ seed, missing, extra, unbacked }).toEqual({
            seed,
            missing: [],
            extra: [],
            unbacked: 0,
          });
          checked += total;
        }
        expect(checked).toBeGreaterThan(0);
      },
    );
  });
});

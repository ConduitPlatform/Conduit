import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { FakeAuthorization } from '../testing/fakeAuthorization.js';
import Authorization from '../Authorization.js';
import { processPossibleConnections } from '../jobs/possibleConnections.js';
import runConnectionJob from '../jobs/processPossibleConnections.js';
import { QueueController } from './queue.controller.js';
import { AdminHandlers } from '../admin/index.js';
import { ResourceHandler } from '../admin/resources.js';
import { constructObjectIndex } from '../utils/index.js';

const FOLDER = { parent: ['Team', 'Folder'], viewer: ['User'] };
const DOC = { folder: ['Folder'], owner: ['User', 'Team'] };
const TEAM = { member: ['User'] };
const INDEXING_LIMIT = 10 * 60 * 1000;

describe('the index after relations and definitions change', () => {
  let authorization: FakeAuthorization;
  const rows = () => authorization.docs.ObjectIndex;
  const stored = () => authorization.docs.Relationship.map(r => r.computedTuple);

  /** User:u reads Doc:d over Team:t and Folder:f, User:o owns it. */
  beforeEach(async () => {
    authorization = new FakeAuthorization();
    await authorization.define('User', {}, {});
    await authorization.define('Team', TEAM, { read: ['member'] });
    await authorization.define('Folder', FOLDER, { read: ['viewer', 'parent->read'] });
    await authorization.define('Doc', DOC, {
      read: ['owner', 'folder->read', 'owner->read'],
    });
    await authorization.relate(
      ['User:u', 'member', 'Team:t'],
      ['Team:t', 'parent', 'Folder:f'],
      ['Folder:f', 'folder', 'Doc:d'],
      ['User:o', 'owner', 'Doc:d'],
    );
    assert.ok(await authorization.can('User:u', 'Doc:d'));
  });
  afterEach(() => mock.restoreAll());

  const change = (name: string, relations: object, read: string[], version = 1) =>
    authorization.resources.updateResourceDefinition(
      { name },
      { name, relations, permissions: { read }, version },
    );
  const expectOnlyOwnerAndMember = async () => {
    assert.ok(await authorization.can('User:u', 'Doc:d'));
    assert.ok(!(await authorization.can('User:stranger', 'Doc:d')));
    assert.ok(await authorization.can('User:o', 'Doc:d'));
  };
  const expectOnlyOwner = async () => {
    assert.ok(!(await authorization.can('User:u', 'Doc:d')));
    assert.ok(!(await authorization.can('User:stranger', 'Doc:d')));
    assert.ok(await authorization.can('User:o', 'Doc:d'));
  };

  describe('relations that are indexed at the same time', () => {
    /** Numbers that look random, the same ones for the same seed. */
    const randomOf = (seed: number) => () =>
      (seed = (seed * 48271) % 2147483647) / 2147483647;
    const chain: [string, string, string][] = [
      ['User:n', 'member', 'Team:n'],
      ['Team:n', 'parent', 'Folder:1'],
      ['Folder:1', 'parent', 'Folder:2'],
      ['Folder:2', 'parent', 'Folder:3'],
      ['Folder:3', 'folder', 'Doc:n'],
    ];
    /** Has the jobs of the relations run together, in another order for each seed. */
    const inAnyOrder = async (relations: typeof chain, check: () => Promise<void>) => {
      const start = structuredClone(authorization.docs);
      for (let seed = 1; seed <= 100; seed++) {
        const random = randomOf(seed);
        Object.assign(authorization.docs, structuredClone(start));
        for (const [subject, relation, object] of relations)
          await authorization.relations.createRelations(subject, relation, [object]);
        authorization.jobs = authorization.jobs
          .map(job => ({ job, at: random() }))
          .sort((a, b) => a.at - b.at)
          .map(({ job }) => job);
        await authorization.runJobsTogether(random);
        await check();
      }
    };

    it('give the access of all to every resource below', async () => {
      const objects = ['Folder:1', 'Folder:2', 'Folder:3', 'Doc:n'];
      await inAnyOrder(chain, async () => {
        for (const object of objects) {
          assert.ok(await authorization.can('User:n', object), object);
        }
        // Such a row would pass for one of an earlier version.
        const unmarked = rows().filter(r => r.inheritanceTree[0] && !r.entityPermission);
        assert.deepEqual(unmarked, []);
      });
    });

    it('come to an end if they go in a circle', async () => {
      let most = 0;
      const circle: typeof chain = [...chain, ['Folder:3', 'parent', 'Folder:1']];
      await inAnyOrder(circle, async () => {
        assert.ok(await authorization.can('User:n', 'Doc:n'));
        most = Math.max(most, rows().length);
      });
      assert.ok(most < 100, `${most} rows`);
    });

    it('build few rows for nothing if all relations go both ways', async () => {
      const { createHash } = crypto;
      let keys = 0;
      const count = (algorithm: string) => (keys++, createHash(algorithm));
      mock.method(crypto, 'createHash', count as typeof createHash);
      syncBuiltinESMExports();
      try {
        const folders = ['Folder:1', 'Folder:2', 'Folder:3', 'Folder:4', 'Folder:5'];
        for (const [i, folder] of folders.entries()) {
          const next = folders[(i + 1) % folders.length];
          await authorization.relations.createRelations(folder, 'parent', [next]);
          await authorization.relations.createRelations(next, 'parent', [folder]);
        }
        await authorization.relations.createRelations('User:n', 'viewer', ['Folder:1']);
        await authorization.runJobs();
        for (const folder of folders)
          assert.ok(await authorization.can('User:n', folder));
      } finally {
        mock.restoreAll();
        syncBuiltinESMExports();
      }
      assert.ok(keys < 10 * rows().length, `${keys} keys for ${rows().length} rows`);
    });

    /** Repeats a job which stopped before the documents got anything from above `kept`. */
    const repeatJob = async (kept: string, asWorker = false) => {
      await authorization.relations.createRelations('User:n', 'viewer', ['Folder:1']);
      await authorization.relations.createRelations('Folder:0', 'parent', ['Folder:1']);
      await authorization.runJobs();
      authorization.docs.ObjectIndex = rows().filter(
        row =>
          row.subjectType !== 'Doc' ||
          row.entityType !== 'Folder' ||
          row.entityId.startsWith(kept),
      );
      const [subject, relation, object] = ['Folder:0', 'parent', 'Folder:1'];
      const data = {
        ...{ subject, relation, object },
        ...{ relatedPermissions: { read: ['read'] }, achievedPermissions: ['read'] },
      };
      if (asWorker) {
        process.env.CONDUIT_SERVER = 'core:55152';
        for (const method of ['initialize', 'initializeEventBus', 'waitForExistence']) {
          mock.method(ConduitGrpcSdk.prototype as any, method, async () => true);
        }
        mock.getter(ConduitGrpcSdk.prototype, 'database', () => ({}) as any);
        await runConnectionJob({ data, attemptsStarted: 2 } as any);
        assert.deepEqual(authorization.delayed, [{ full: true, keep: true }]);
      } else await processPossibleConnections(data, true);
      await authorization.relations.createRelation('User:z', 'viewer', 'Folder:0');
    };

    it('give it also if a job stopped after it had written some rows', async () => {
      await authorization.relate(...chain.slice(1));
      await repeatJob('3');
      assert.ok(await authorization.can('User:z', 'Doc:n'));
    });

    it('give it also if the worker starts such a job again', async () => {
      await authorization.relate(...chain.slice(1));
      await repeatJob('3', true);
      assert.ok(await authorization.can('User:z', 'Doc:n'));
    });

    it('give it to all below if these are more than one page', async () => {
      const docs: string[] = [];
      for (const folder of ['Folder:3a', 'Folder:3b', 'Folder:3c']) {
        const inFolder = [...Array(210)].map((_, i) => `Doc:${folder.slice(7)}${i}`);
        await authorization.relations.createRelations('Folder:1', 'parent', [folder]);
        await authorization.relations.createRelations(folder, 'folder', inFolder);
        docs.push(...inFolder);
      }
      await repeatJob('3');
      for (const doc of docs) assert.ok(await authorization.can('User:z', doc), doc);
    });
  });

  describe('a relation that was revoked', () => {
    const revoke = () =>
      authorization.relations.deleteRelation('Team:t', 'parent', 'Folder:g');
    beforeEach(() =>
      authorization.relations.createRelations('Team:t', 'parent', ['Folder:g']),
    );
    const expectNothing = async () => {
      await authorization.runJobs();
      assert.ok(!(await authorization.can('User:u', 'Folder:g')));
      assert.deepEqual(
        rows().filter(r => r.subject.startsWith('Folder:g') && r.inheritanceTree.length),
        [],
      );
      const { ActorIndex } = authorization.docs;
      assert.ok(!ActorIndex.some(row => row.entity === 'Folder:g#parent'));
    };

    it('gives nothing if its jobs run afterwards', async () => {
      await revoke();
      await expectNothing();
    });

    it('gives nothing if it was revoked between its jobs', async () => {
      await authorization.nextJob().run();
      await revoke();
      authorization.before = async call => {
        assert.notEqual(call, 'ObjectIndex.createMany', 'gave access for a moment');
      };
      await expectNothing();
    });

    for (const [name, call] of [
      ['first', 'ActorIndex.create'],
      ['second', 'ObjectIndex.createMany'],
    ]) {
      it(`gives nothing if it was revoked while its ${name} job writes`, async () => {
        if (name === 'second') await authorization.nextJob().run();
        authorization.once(at => at === call, revoke);
        await expectNothing();
      });
    }

    it('gives nothing to what is below either', async () => {
      await authorization.relate(['Folder:g', 'folder', 'Doc:e']);
      assert.ok(await authorization.can('User:u', 'Doc:e'));
      await revoke();
      await authorization.relations.createRelations('Team:t', 'parent', ['Folder:g']);
      await authorization.nextJob().run();
      authorization.once(
        (at, query) => at === 'ObjectIndex.createMany' && query[0].subjectId === 'e',
        revoke,
      );
      await authorization.runJobs();
      assert.ok(!(await authorization.can('User:u', 'Doc:e')));
    });

    it('gives access again if it is created again while its rows are deleted', async () => {
      await authorization.runJobs();
      authorization.once(
        at => at === 'ObjectIndex.deleteMany',
        async () => {
          await authorization.relations.createRelation('Team:t', 'parent', 'Folder:g');
          await authorization.runJobs();
        },
      );
      await revoke();
      await authorization.runJobs();
      assert.ok(await authorization.can('User:u', 'Folder:g'));
    });
  });

  describe('a relation whose removal fails after it was deleted', () => {
    const ways: Record<string, () => Promise<unknown>> = {
      deleteRelation: () =>
        authorization.relations.deleteRelation('Folder:f', 'folder', 'Doc:d'),
      deleteRelationById: () => {
        const { _id } = authorization.docs.Relationship.find(
          relation => relation.computedTuple === 'Folder:f#folder@Doc:d',
        )!;
        return authorization.relations.deleteRelationById(_id);
      },
      deleteAllRelations: () =>
        Authorization.prototype.deleteAllRelations.call(
          { relationsController: authorization.relations } as any,
          { request: { subject: 'Folder:f' } } as any,
          () => assert.fail('answered as if it had worked'),
        ),
    };
    for (const [name, revoke] of Object.entries(ways)) {
      it(`gives nothing for long after ${name}`, async () => {
        authorization.once(
          at => at === 'ActorIndex.deleteMany',
          async () => {
            throw new Error('connection reset');
          },
        );
        await assert.rejects(revoke(), /connection reset/);
        assert.ok(!stored().includes('Folder:f#folder@Doc:d'));
        await authorization.runJobs();
        await expectOnlyOwner();
      });
    }

    /** As if the index jobs that wait took hours. */
    const runChecksOnly = async () => {
      for (let i = 0; i < 5; i++) {
        const checks = authorization.jobs.filter(job => job.name === 'check');
        authorization.jobs = authorization.jobs.filter(job => job.name !== 'check');
        for (const check of checks) await check.run();
        for (const data of authorization.delayed.splice(0)) {
          await authorization.index.checkIndex(data);
        }
      }
    };

    it('gives nothing for long if many index jobs wait', async () => {
      await authorization.relations.createRelations('User:n', 'viewer', ['Folder:f']);
      authorization.once(
        at => at === 'ObjectIndex.deleteMany',
        async () => {
          throw new Error('connection reset');
        },
      );
      await assert.rejects(ways.deleteRelation(), /connection reset/);
      assert.ok(await authorization.can('User:u', 'Doc:d'));
      await runChecksOnly();
      await expectOnlyOwner();
      assert.ok(authorization.jobs.length > 0);
    });

    it('gives access if it is created again before the rest is removed', async () => {
      authorization.once(
        at => at === 'ObjectIndex.deleteMany',
        async () => {
          throw new Error('connection reset');
        },
      );
      await assert.rejects(ways.deleteRelation(), /connection reset/);
      await authorization.relations.createRelation('Folder:f', 'folder', 'Doc:d');
      await authorization.runJobs();
      assert.ok(await authorization.can('User:u', 'Doc:d'));
    });

    it('keeps its access, or gets it again, if it was not deleted', async () => {
      const removed = [{ subject: 'Folder:f', relation: 'folder', object: 'Doc:d' }];
      await authorization.index.checkIndex({ removed });
      assert.ok(await authorization.can('User:u', 'Doc:d'));
      authorization.docs.ObjectIndex = rows().filter(
        row => row.subjectId !== 'd' || !row.inheritanceTree.length,
      );
      assert.ok(!(await authorization.can('User:u', 'Doc:d')));
      await authorization.index.checkIndex({ removed });
      await authorization.runJobs();
      assert.ok(await authorization.can('User:u', 'Doc:d'));
    });

    it('is no error if there is none', async () => {
      let answer;
      await Authorization.prototype.deleteAllRelations.call(
        { relationsController: authorization.relations } as any,
        { request: { subject: 'Folder:none' } } as any,
        (...args: unknown[]) => (answer = args),
      );
      assert.deepEqual(answer, [null, {}]);
    });
  });

  describe('a relation that SQL stored twice', () => {
    const tuple = 'Team:t#parent@Folder:f';
    const ways: Record<string, () => Promise<unknown>> = {
      deleteRelation: () =>
        authorization.relations.deleteRelation('Team:t', 'parent', 'Folder:f'),
      deleteRelationById: () => {
        const { _id } = authorization.docs.Relationship.find(
          relation => relation.computedTuple === tuple,
        )!;
        return authorization.relations.deleteRelationById(_id);
      },
      deleteAllRelations: async () => {
        // the second copy arrives after the relations were read
        const [copy] = authorization.docs.Relationship.splice(1, 1);
        authorization.once(
          (at, query) => at === 'Relationship.findMany' && !!query.computedTuple,
          async () => void authorization.docs.Relationship.push(copy),
        );
        await authorization.relations.deleteAllRelations({ subject: 'Team:t' });
      },
    };
    for (const [name, revoke] of Object.entries(ways)) {
      it(`is gone after ${name}`, async () => {
        const { _id, ...relation } = authorization.docs.Relationship.find(
          ({ computedTuple }) => computedTuple === tuple,
        )!;
        authorization.leave('Relationship', relation);
        await revoke();
        await authorization.runJobs();
        assert.ok(!stored().includes(tuple));
        await expectOnlyOwner();
      });
    }

    it('leaves one alone whose ids differ in case only', async () => {
      authorization.ignoreCase = true; // as on MySQL and MariaDB
      authorization.leave('Relationship', {
        ...{ subject: 'Team:T', relation: 'parent', resource: 'Folder:f' },
        computedTuple: 'Team:T#parent@Folder:f',
      });
      await ways.deleteRelation();
      assert.ok(!stored().includes(tuple));
      assert.ok(stored().includes('Team:T#parent@Folder:f'));
    });
  });

  describe('a changed definition', () => {
    it('takes inherited access away, and no other', async () => {
      const kept = rows().filter(row => !row.entity.startsWith('Team:t'));
      await change('Folder', FOLDER, ['viewer']);
      await authorization.runJobs();
      await expectOnlyOwner();
      const left = new Set(rows().map(row => row._id));
      const team = rows().filter(row => row.subject.startsWith('Team:t'));
      assert.equal(team.length, 1);
      assert.ok(
        kept.every(row => left.has(row._id)),
        'a valid row was written anew',
      );
    });

    it('takes public access away', async () => {
      await change('Folder', FOLDER, ['*']);
      await authorization.runJobs();
      assert.ok(await authorization.can('User:stranger', 'Doc:d'));
      await change('Folder', FOLDER, ['viewer'], 2);
      await authorization.runJobs();
      await expectOnlyOwner();
    });

    it('keeps public access that the object gives itself', async () => {
      // 0.16.35 did not store the row of Doc:d if there was an inherited one.
      await change('Folder', FOLDER, ['*']);
      await authorization.runJobs();
      await change('Doc', DOC, ['*', 'folder->read']);
      await authorization.runJobs();
      const direct = rows().find(
        r => r.subject === 'Doc:d#read' && !r.inheritanceTree[0],
      );
      assert.equal(direct?.entity, '*');
      await change('Folder', FOLDER, ['viewer'], 2);
      await authorization.runJobs();
      assert.ok(await authorization.can('User:stranger', 'Doc:d'));
    });

    it('keeps public access to resources without relations after a rebuild', async () => {
      await authorization.define('Page', { owner: ['User'] }, { read: ['owner', '*'] });
      await authorization.relate(['User:u', 'owner', 'Page:p']);
      await authorization.relations.deleteRelation('User:u', 'owner', 'Page:p');
      const noLongerGiven = constructObjectIndex('Doc:d', 'read', '*', 'Doc:d', []);
      authorization.leave('ObjectIndex', noLongerGiven);
      assert.ok(await authorization.can('User:stranger', 'Page:p'));
      const call = { request: { bodyParams: {} } } as any;
      await AdminHandlers.prototype.reconstructIndices.call({} as any, call, () => {});
      await authorization.runJobs();
      assert.ok(await authorization.can('User:stranger', 'Page:p'));
      await expectOnlyOwnerAndMember();
    });

    it('takes access away that a running job wrote with the old definition', async () => {
      await authorization.relations.createRelations('Folder:f', 'folder', ['Doc:e']);
      await authorization.nextJob().run();
      authorization.once(
        at => at === 'ObjectIndex.createMany',
        async () => {
          await change('Folder', FOLDER, ['viewer']);
          // everything that follows the change runs before the job goes on
          await authorization.runJobs();
        },
      );
      await authorization.runJobs(false);
      assert.ok(!(await authorization.can('User:u', 'Doc:e')));
    });

    it('takes public access away that a running job wrote for the type', async () => {
      await change('Folder', FOLDER, ['*']);
      await authorization.runJobs();
      await authorization.relations.createRelations('Team:t', 'parent', ['Folder:g']);
      authorization.once(
        at => at === 'ObjectIndex.createMany',
        async () => {
          await change('Folder', FOLDER, ['viewer'], 2);
          await authorization.runJobs();
        },
      );
      await authorization.runJobs(false);
      assert.ok(!(await authorization.can('User:stranger', 'Folder:g')));
    });

    it('gives access again that comes back while it is taken away', async () => {
      await change('Folder', FOLDER, ['viewer']);
      authorization.once(
        at => at === 'ObjectIndex.deleteMany',
        async () => {
          await change('Folder', FOLDER, ['viewer', 'parent->read'], 2);
          // its jobs find every row still in place
          await authorization.runJobs();
        },
      );
      await authorization.runJobs();
      assert.ok(await authorization.can('User:u', 'Doc:d'));
    });

    it('is checked once for several changes', async () => {
      await change('Folder', FOLDER, ['viewer']);
      await change('Team', TEAM, [], 1);
      let reads = 0;
      authorization.before = async (call, query) => {
        if (call === 'ObjectIndex.findMany' && !Object.keys(query).length) reads++;
      };
      await authorization.runJobs();
      assert.equal(reads, 1);
      await expectOnlyOwner();
    });

    it('is checked later if the process stops after storing it', async () => {
      authorization.once(
        at => at === 'ResourceDefinition.findByIdAndUpdate',
        async () => {
          assert.deepEqual(authorization.delayed, [{ changed: 'Folder' }]);
        },
      );
      await change('Folder', FOLDER, ['viewer']);
      authorization.jobs = []; // it never came to that
      authorization.waitingChecks = 0;
      authorization.delayed = [{ changed: 'Folder' }];
      await authorization.runJobs();
      await expectOnlyOwner();
    });

    it('is checked if it is stored but an error is returned', async () => {
      const { ResourceDefinition } = authorization.docs;
      authorization.once(
        at => at === 'ResourceDefinition.findByIdAndUpdate',
        async () => {
          const folder = ResourceDefinition.find(({ name }) => name === 'Folder')!;
          Object.assign(folder, { version: 1, permissions: { read: ['viewer'] } });
          throw new Error('connection reset');
        },
      );
      await assert.rejects(change('Folder', FOLDER, ['viewer']), /connection reset/);
      // The module that owns the type sends it again.
      const again = await change('Folder', FOLDER, ['viewer']);
      assert.equal(again.status, 'acknowledged');
      await authorization.runJobs();
      await expectOnlyOwner();
    });

    it('indexes nothing else once every way to the same access is stored', async () => {
      const outdated = constructObjectIndex('Doc:x', 'read', 'member', 'Team:t', [
        'Team:t#parent@Folder:x',
      ]);
      const indexed = async (version: number) => {
        const read = version % 2 ? ['viewer'] : ['viewer', 'parent->read'];
        await change('Folder', FOLDER, read, version);
        await authorization.nextJob().run();
        const count = authorization.jobs.filter(job => job.last).length;
        await authorization.runJobs();
        return count;
      };
      authorization.leave('ObjectIndex', outdated);
      await authorization.index.checkIndex({ full: true, keep: true });
      await authorization.runJobs();
      assert.ok((await indexed(1)) > 0);
      await indexed(2);
      assert.equal(await indexed(3), 0);
      await expectOnlyOwner();
    });

    it('does not make new relations wait for what the check indexes', async () => {
      await change('Folder', FOLDER, ['viewer']);
      await authorization.nextJob().run();
      assert.ok(authorization.jobs.some(job => job.last));
      await authorization.relations.createRelations('User:n', 'viewer', ['Folder:f']);
      while (authorization.jobs.some(job => !job.last))
        await authorization.nextJob().run();
      assert.ok(authorization.jobs.some(job => job.last));
      assert.ok(await authorization.can('User:n', 'Doc:d'));
      while (!authorization.jobs.some(job => job.name === 'connection')) {
        await authorization.nextJob().run();
      }
      assert.ok(authorization.jobs.every(job => job.last));
    });

    it('keeps the index while the admin API changes it', async () => {
      const before = rows().map(row => row._id);
      const { _id } = authorization.docs.ResourceDefinition.find(d => d.name === 'Doc')!;
      const params = {
        ...{ id: _id, relations: DOC, version: 1 },
        permissions: { read: ['owner', 'folder->read'], edit: ['owner'] },
      };
      await ResourceHandler.prototype.patchResource({ request: { params } } as any);
      assert.deepEqual(
        rows().map(row => row._id),
        before,
      );
      await authorization.runJobs();
      assert.ok(await authorization.can('User:u', 'Doc:d'));
      assert.ok(await authorization.can('User:o', 'Doc:d', 'edit'));
    });
  });

  describe('a deleted type', () => {
    beforeEach(async () => {
      await change('Folder', FOLDER, ['viewer', 'parent->read', '*']);
      await authorization.runJobs();
      assert.ok(await authorization.can('User:stranger', 'Doc:d'));
    });

    it('gives nothing any more, also if it is defined again', async () => {
      await authorization.resources.deleteResource('Folder');
      await expectOnlyOwner();
      const names = [...stored(), ...authorization.docs.ActorIndex.map(r => r.entity)];
      assert.ok(!names.some(name => name.includes('Folder:')));

      await authorization.define('Folder', FOLDER, { read: ['viewer', 'parent->read'] });
      await authorization.runJobs();
      await expectOnlyOwner();
    });

    it('takes a relation with it that is created meanwhile', async () => {
      authorization.once(
        at => at === 'ResourceDefinition.deleteOne',
        () => authorization.relations.createRelation('User:o', 'viewer', 'Folder:f'),
      );
      await authorization.resources.deleteResource('Folder');
      await authorization.runJobs();
      assert.ok(!stored().includes('User:o#viewer@Folder:f'));
      assert.ok(!(await authorization.can('User:o', 'Folder:f')));
    });

    it('gives nothing over the admin API, but its relations count again later', async () => {
      const { _id } = authorization.docs.ResourceDefinition.find(
        definition => definition.name === 'Folder',
      )!;
      const deleteResource = (id: string) =>
        ResourceHandler.prototype.deleteResource({ request: { params: { id } } } as any);
      await deleteResource(_id);
      await authorization.runJobs();
      await expectOnlyOwner();
      await assert.rejects(deleteResource(_id), /Resource does not exist/);

      authorization.once(
        at => at === 'ResourceDefinition.create',
        () => authorization.runJobs(false), // a job without the type writes nothing
      );
      await authorization.define('Folder', FOLDER, { read: ['viewer', 'parent->read'] });
      await authorization.runJobs();
      assert.ok(await authorization.can('User:u', 'Doc:d'));
      assert.ok(!(await authorization.can('User:stranger', 'Doc:d')));
    });

    it('gives access again if it is defined again while its rows are deleted', async () => {
      authorization.once(
        at => at === 'ObjectIndex.deleteMany',
        async () => {
          await authorization.define('Folder', FOLDER, {
            read: ['viewer', 'parent->read'],
          });
          // its jobs find the rows still in place
          await authorization.runJobs();
        },
      );
      await authorization.resources.deleteResource('Folder', true);
      await authorization.runJobs();
      assert.ok(await authorization.can('User:u', 'Doc:d'));
      assert.ok(!(await authorization.can('User:stranger', 'Doc:d')));
    });

    it('does not make a waiting job fail', async () => {
      await authorization.relations.createRelations('Team:t', 'parent', ['Folder:g']);
      await authorization.relations.createRelations('Folder:f', 'folder', ['Doc:e']);
      const { _id } = authorization.docs.ResourceDefinition.find(
        d => d.name === 'Folder',
      )!;
      const request = { params: { id: _id } };
      await ResourceHandler.prototype.deleteResource({ request } as any);
      await authorization.runJobs();
      assert.ok(!(await authorization.can('User:u', 'Doc:e')));
    });
  });

  describe('the check of the whole index', () => {
    const full = async () => {
      await authorization.index.checkIndex({ full: true });
      await authorization.runJobs();
    };

    it('changes nothing in an index that is right', async () => {
      const before = structuredClone(authorization.docs);
      await full();
      assert.deepEqual(authorization.docs, before);
    });

    it('removes what earlier versions left behind', async () => {
      const gone = 'Team:t#owner@Doc:d';
      authorization.leave(
        'ObjectIndex',
        constructObjectIndex('Doc:d', 'read', 'member', 'Team:t', [gone]),
        constructObjectIndex('Doc:d', 'read', '*', 'Folder:f', ['Folder:f#folder@Doc:d']),
      );
      authorization.leave('ActorIndex', { subject: 'User:x', entity: 'Doc:d#owner' });
      assert.ok(await authorization.can('User:x', 'Doc:d'));
      await full();
      assert.ok(!(await authorization.can('User:x', 'Doc:d')));
      assert.ok(await authorization.can('User:u', 'Doc:d'));
      assert.ok(await authorization.can('User:o', 'Doc:d'));
    });

    it('stores the access that an outdated row of earlier versions had hidden', async () => {
      const { ObjectIndex } = authorization.docs;
      authorization.docs.ObjectIndex = ObjectIndex.filter(
        row => !(row.subject === 'Doc:d#read' && row.entity === 'Team:t#member'),
      );
      const outdated = ['Team:t#owner@Doc:d'];
      authorization.leave(
        'ObjectIndex',
        constructObjectIndex('Doc:d', 'read', 'member', 'Team:t', outdated),
      );
      // The process stops before the row is deleted, and the check runs again.
      authorization.once(
        at => at === 'ObjectIndex.deleteMany',
        async () => {
          throw new Error('stopped');
        },
      );
      await assert.rejects(authorization.index.checkIndex({ full: true }), /stopped/);
      assert.ok(authorization.jobs.length > 0);
      await full();
      assert.ok(await authorization.can('User:u', 'Doc:d'));
      assert.ok(!rows().some(row => row.inheritanceTree.includes(outdated[0])));
    });

    it('stores it also if resources above the row lack it too', async () => {
      const { ObjectIndex } = authorization.docs;
      authorization.docs.ObjectIndex = ObjectIndex.filter(
        row => !/^(Team:t#member|.*->)/.test(row.entity) || row.subject === 'Team:t#read',
      );
      authorization.leave(
        'ObjectIndex',
        constructObjectIndex('Doc:d', 'read', 'member', 'Team:t', ['Team:t#owner@Doc:d']),
      );
      assert.ok(!(await authorization.can('User:u', 'Folder:f')));
      await full();
      assert.ok(await authorization.can('User:u', 'Doc:d'));
    });

    it('does not interrupt that access after a start', async () => {
      await full(); // finds nothing, but an older version may have run since
      const outdated = ['Team:t#owner@Doc:d'];
      authorization.docs.ObjectIndex = rows().filter(
        row => row.subject !== 'Doc:d#read' || row.entity !== 'Team:t#member',
      );
      authorization.leave(
        'ObjectIndex',
        constructObjectIndex('Doc:d', 'read', 'member', 'Team:t', outdated),
      );
      const isLeft = () => rows().some(r => r.inheritanceTree.includes(outdated[0]));
      await authorization.index.checkIndex({ full: true, keep: true });
      // The second check waits for the index jobs.
      await authorization.index.checkIndex(authorization.delayed.shift()!);
      assert.ok(isLeft());
      while (authorization.jobs.length) await authorization.nextJob().run();
      authorization.before = async () => {
        authorization.before = async () => {};
        assert.ok(await authorization.can('User:u', 'Doc:d'));
      };
      await authorization.index.checkIndex(authorization.delayed.shift()!);
      assert.ok(!isLeft());
      assert.ok(await authorization.can('User:u', 'Doc:d'));
    });

    it('waits for the index jobs as long as they get fewer', async () => {
      authorization.leave(
        'ObjectIndex',
        constructObjectIndex('Doc:d', 'read', '*', 'Folder:f', ['Folder:f#folder@Doc:d']),
      );
      const next = () => authorization.index.checkIndex(authorization.delayed.shift()!);
      const isLeft = () => authorization.can('User:stranger', 'Doc:d');
      let now = Date.now();
      mock.method(Date, 'now', () => now);
      await authorization.index.checkIndex({ full: true, keep: true });
      assert.ok(authorization.jobs.length > 3);
      for (const _ of [1, 2, 3]) {
        now += 9 * 60 * 1000;
        await next();
        assert.ok(await isLeft());
        authorization.jobs.shift();
      }
      now += 11 * 60 * 1000; // a job ran, but others were added
      authorization.jobs.push(authorization.jobs[0], authorization.jobs[0]);
      await next();
      assert.ok(!(await isLeft()));
    });

    const waitWith = async (stepsAt: (minute: number) => number) => {
      authorization.leave(
        'ObjectIndex',
        constructObjectIndex('Doc:d', 'read', '*', 'Folder:f', ['Folder:f#folder@Doc:d']),
      );
      const start = Date.now();
      let minute = 0;
      mock.method(Date, 'now', () => start + minute * 60 * 1000);
      const queue = QueueController.getInstance() as any;
      queue.indexingSteps = async () => stepsAt(minute);
      await authorization.index.checkIndex({ full: true, keep: true });
      while (await authorization.can('User:stranger', 'Doc:d')) {
        assert.ok(++minute < 1000);
        await authorization.index.checkIndex(authorization.delayed.shift()!);
      }
      return minute;
    };

    it('does not take fewer jobs than before for fewer than ever', async () => {
      const steps = [9, 5, 9, 6];
      const minute = await waitWith(minute => steps[minute] ?? steps[2 + (minute % 2)]);
      assert.equal(minute, 11); // 5 were left after one minute
    });

    it('does not wait for more than six hours if they get fewer', async () => {
      assert.equal(await waitWith(minute => 1000 - minute), 6 * 60);
    });

    it('does not wait for the index jobs for ever', async () => {
      authorization.leave(
        'ObjectIndex',
        constructObjectIndex('Doc:d', 'read', '*', 'Folder:f', ['Folder:f#folder@Doc:d']),
      );
      await authorization.index.checkIndex({ full: true, keep: true });
      assert.ok(authorization.jobs.length > 0);
      const [{ after }] = authorization.delayed;
      await authorization.index.checkIndex(authorization.delayed.shift()!);
      mock.method(Date, 'now', () => after! + INDEXING_LIMIT);
      await authorization.index.checkIndex(authorization.delayed.shift()!);
      assert.ok(!(await authorization.can('User:stranger', 'Doc:d')));
    });
  });
});

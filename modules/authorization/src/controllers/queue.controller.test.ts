import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { QueueController } from './queue.controller.js';

type Added = { data: any; jobId?: string; delay?: number; priority?: number };

/** The controller with queues that only note what is added. */
function controllerWith(state: string) {
  const added: Added[] = [];
  const waiting: { data: any }[] = [];
  const queue = {
    getJobState: async () => state,
    getWaiting: async () => waiting,
    add: async (_: string, data: any, opts: object) => added.push({ data, ...opts }),
    addBulk: async (jobs: { data: any; opts?: object }[]) =>
      jobs.forEach(({ data, opts }) => added.push({ data, ...opts })),
  };
  const controller: QueueController = Object.assign(
    Object.create(QueueController.prototype),
    { checkQueue: queue, authorizationQueue: queue, connectionQueue: queue },
  );
  return { controller, added, waiting };
}

describe('the check at the start', () => {
  it('is one for all instances that start together', async () => {
    const { controller, added } = controllerWith('waiting');
    await controller.addStartCheck();
    assert.deepEqual(
      added.map(job => job.jobId),
      ['start'],
    );
  });

  it('is followed by another one if it runs already', async () => {
    const { controller, added } = controllerWith('active');
    await controller.addStartCheck();
    assert.equal(added.length, 2);
    assert.match(added[0].jobId!, /^later-/);
    assert.deepEqual(added[0].data, { full: true, keep: true });
    assert.ok(added[0].delay! > 0);
  });
});

describe('a revocation that failed', () => {
  const relation = { subject: 'User:u', relation: 'owner', object: 'Doc:d' };

  it('is finished at once, in jobs of a limited size', async () => {
    const { controller, added } = controllerWith('unknown');
    await controller.addRemovalJobs(Array(1001).fill(relation));
    assert.deepEqual(
      added.map(job => [job.data.removed.length, job.delay]),
      [
        [1000, undefined],
        [1, undefined],
      ],
    );
  });

  it('does not count as a check that others can leave their work to', async () => {
    const { controller, waiting } = controllerWith('unknown');
    waiting.push({ data: { removed: [relation] } });
    assert.equal(await controller.hasWaitingCheck(), false);
    waiting.push({ data: { changed: 'Doc' } });
    assert.equal(await controller.hasWaitingCheck(), true);
  });
});

describe('index jobs', () => {
  it('have a lower priority in the background only', async () => {
    const { controller, added } = controllerWith('unknown');
    const relation = { subject: 'User:u', relation: 'owner', object: 'Doc:d' };
    for (const inBackground of [undefined, true]) {
      await controller.addRelationIndexJob([relation], inBackground);
      const [subject, object] = ['User:u', 'Doc:d'];
      await controller.addPossibleConnectionJob(
        object,
        subject,
        'owner',
        {},
        [],
        inBackground,
      );
    }
    assert.deepEqual(
      added.map(job => job.priority),
      [undefined, undefined, 1, 1],
    );
  });
});

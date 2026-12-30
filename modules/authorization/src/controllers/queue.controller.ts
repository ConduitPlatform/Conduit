import { Job, Queue, Worker } from 'bullmq';
import { randomUUID } from 'crypto';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import { Cluster, Redis } from 'ioredis';
import {
  ConstructRelationIndexWorkerData,
  createConstructRelationIndexProcessor,
  createProcessPossibleConnectionsProcessor,
} from '../jobs/index.js';
import { inTime, LIMIT_MS } from '../utils/inTime.js';
import { Definitions } from '../utils/relationPaths.js';

const INDEX_QUEUE = 'authorization-index-queue';
// Versions up to 0.17.0-alpha.14 do not know this queue. They index a relation without
// looking if it is stored, which would give the access of a deleted one back.
const FALLBACK_QUEUE = 'authorization-fallback-queue';

// A job that is given up leaves access missing, or access that was revoked, and running one
// again is harmless. The attempts last for half an hour, as the database can be away.
const defaultJobOptions = {
  attempts: 12,
  backoff: { type: 'exponential', delay: 1000 },
  // a failed job keeps the trace of its last attempt only
  stackTraceLimit: 1,
};
const jobRemoval = {
  removeOnComplete: {
    age: 3600,
    count: 1000,
  },
  removeOnFail: {
    age: 24 * 3600,
  },
};
// The same goes for a job whose instance stopped.
const maxStalledCount = 10;
// The call behind a fallback job has ended by then: Database ends a transaction after a
// minute, and a removal is tried four times at most.
const FALLBACK_DELAY_MS = 5 * 60 * 1000;

/** Jobs that wait behind a call which does their work itself. */
export type FallbackJobs = {
  /** Leaves the work to the jobs, now. */
  run(): Promise<void>;
  /** The work is done. */
  cancel(): Promise<void>;
};

export class QueueController {
  private static _instance: QueueController;
  private readonly redisConnection: Redis | Cluster;
  private authorizationQueue: Queue;
  private fallbackQueue: Queue;
  private connectionQueue: Queue;

  constructor(private readonly grpcSdk: ConduitGrpcSdk) {
    this.redisConnection = this.grpcSdk.redisManager.getUnprefixedClient();
    this.authorizationQueue = this.initializeRelationIndexQueue(INDEX_QUEUE);
    this.fallbackQueue = this.initializeRelationIndexQueue(FALLBACK_QUEUE);
    this.connectionQueue = this.initializeConnectionQueue();
  }

  static getInstance(grpcSdk?: ConduitGrpcSdk) {
    if (QueueController._instance) return QueueController._instance;
    if (grpcSdk) {
      return (QueueController._instance = new QueueController(grpcSdk));
    }
    throw new Error('No grpcSdk instance provided!');
  }

  initializeRelationIndexQueue(name: string) {
    return new Queue(name, {
      ...this.grpcSdk.redisManager.bullMQOptions(this.redisConnection),
      defaultJobOptions,
    });
  }

  initializeConnectionQueue() {
    return new Queue('authorization-connection-queue', {
      ...this.grpcSdk.redisManager.bullMQOptions(this.redisConnection),
      defaultJobOptions,
    });
  }

  addRelationIndexWorker() {
    for (const name of [INDEX_QUEUE, FALLBACK_QUEUE]) this.startRelationIndexWorker(name);
  }

  private startRelationIndexWorker(name: string) {
    const worker = new Worker(name, createConstructRelationIndexProcessor(this.grpcSdk), {
      concurrency: 5,
      maxStalledCount,
      ...this.grpcSdk.redisManager.bullMQOptions(this.redisConnection),
      ...jobRemoval,
      // autorun: true,
    });
    worker.on('active', job => {
      ConduitGrpcSdk.Logger.info(`Index ${job.id} started`);
    });
    worker.on('completed', job => {
      ConduitGrpcSdk.Logger.info(`Index ${job.id} completed`);
    });
    worker.on('error', (error: Error) => {
      ConduitGrpcSdk.Logger.error(`Job error:`);
      ConduitGrpcSdk.Logger.error(error);
    });

    worker.on('failed', (job, error) => {
      ConduitGrpcSdk.Logger.error(`Job error:`);
      ConduitGrpcSdk.Logger.error(error);
    });
  }

  addConnectionWorker() {
    const worker = new Worker(
      'authorization-connection-queue',
      createProcessPossibleConnectionsProcessor(),
      {
        concurrency: 5,
        maxStalledCount,
        ...this.grpcSdk.redisManager.bullMQOptions(this.redisConnection),
        ...jobRemoval,
        // autorun: true,
      },
    );
    worker.on('active', job => {
      ConduitGrpcSdk.Logger.info(`Connection ${job.id} started`);
    });
    worker.on('completed', job => {
      ConduitGrpcSdk.Logger.info(`Connection ${job.id} completed`);
    });
    worker.on('error', error => {
      ConduitGrpcSdk.Logger.error(`Job error:`);
      ConduitGrpcSdk.Logger.error(error);
    });
    worker.on('failed', (job, error) => {
      ConduitGrpcSdk.Logger.error(`Job error:`);
      ConduitGrpcSdk.Logger.error(error);
    });
  }

  async addRelationIndexJob(
    relations: { subject: string; relation: string; object: string }[],
  ) {
    if (!relations.length) {
      throw new ModuleError(errors.RELATIONS_REQUIRED);
    }
    await this.authorizationQueue.addBulk(
      relations.map(r => {
        return {
          name: randomUUID(),
          data: {
            relation: r,
          },
        };
      }),
    );
  }

  /**
   * To be called before anything is stored. The jobs only run on their own, after a while,
   * when the caller does neither `run` nor `cancel` them: because it stopped, or because it
   * does not know how its last step ended. They find out what is stored and index that.
   */
  async addFallbackJobs(work: ConstructRelationIndexWorkerData[]): Promise<FallbackJobs> {
    const jobs = await this.fallbackQueue.addBulk(
      work.map(data => ({
        name: randomUUID(),
        data,
        opts: { delay: FALLBACK_DELAY_MS },
      })),
    );
    // A failure is no reason to fail the call, or to hold it: the jobs are still there, and
    // harmless.
    const each = async (action: (job: Job) => Promise<void>) => {
      const all = Promise.allSettled(jobs.map(action)).then(results => {
        const failed = results.find(({ status }) => status === 'rejected');
        if (failed) throw (failed as PromiseRejectedResult).reason;
      });
      await inTime(all, LIMIT_MS + jobs.length).catch(e =>
        ConduitGrpcSdk.Logger.warn(`Fallback index jobs are left to run later: ${e}`),
      );
    };
    return {
      run: () => each(job => job.promote()),
      cancel: () => each(job => job.remove()),
    };
  }

  /**
   * Has a job check every row: now, before all jobs that wait and against the relations too,
   * or when nothing that is being written can follow any more. One that is waiting serves for
   * all. It is never replaced, as a run that failed needs to know which definitions there
   * were before it.
   */
  async addRowCheck(when: 'now' | 'later') {
    const minute = Math.floor(Date.now() / 60_000);
    await this.fallbackQueue.add(
      randomUUID(),
      {
        versions: await Definitions.versions(),
        ...(when === 'now' ? { relations: true } : {}),
      },
      when === 'now'
        ? { lifo: true, deduplication: { id: 'rows-now', keepLastIfActive: true } }
        : {
            // a full delay also after the last call of that minute
            delay: FALLBACK_DELAY_MS + 60_000,
            deduplication: { id: `rows-${minute}` },
          },
    );
  }

  async addPossibleConnectionJob(
    object: string,
    subject: string,
    relation: string,
    relatedPermissions: { [key: string]: string[] },
    achievedPermissions: string[],
  ) {
    await this.connectionQueue.add(randomUUID(), {
      object,
      subject,
      relation,
      relatedPermissions,
      achievedPermissions,
    });
  }

  async waitForIdle() {
    let waitingCount = await this.authorizationQueue.count();
    while (waitingCount > 0) {
      await ConduitGrpcSdk.Sleep(1000);
      waitingCount = await this.authorizationQueue.count();
    }
    return;
  }
}

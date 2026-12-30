import path from 'path';
import { Job, Queue, Worker } from 'bullmq';
import { randomUUID } from 'crypto';
import { status } from '@grpc/grpc-js';
import { ConduitGrpcSdk, GrpcError, sleep } from '@conduitplatform/grpc-sdk';
import { Cluster, Redis } from 'ioredis';
import { fileURLToPath } from 'node:url';
import type { CheckIndexData, RelationOf } from './index.controller.js';

/**
 * A job checks its rows after it wrote them, so one that stopped in between has to run
 * again.
 */
const RETRIES = { attempts: 8, backoff: { type: 'exponential', delay: 1000 } };
/** Longer than a definition takes to be stored; then the check runs if nothing starts it. */
const CHECK_DELAY_MS = 5 * 60 * 1000;
const REMOVALS_PER_JOB = 1000;
/** Workers that stop make a job stall. By default it is given up the second time. */
const STALLS = { maxStalledCount: 5 };

/** After all jobs without a priority, such as those of new relations. */
const BACKGROUND = { priority: 1 };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export class QueueController {
  private static _instance: QueueController;
  private readonly redisConnection: Redis | Cluster;
  private authorizationQueue: Queue;
  private connectionQueue: Queue;
  private checkQueue: Queue;
  private checkWorker?: Worker;

  constructor(private readonly grpcSdk: ConduitGrpcSdk) {
    this.redisConnection = this.grpcSdk.redisManager.getClient();
    this.authorizationQueue = this.initializeRelationIndexQueue();
    this.connectionQueue = this.initializeConnectionQueue();
    this.checkQueue = new Queue('authorization-check-queue', {
      connection: this.redisConnection,
      defaultJobOptions: {
        // about half an hour, as nothing else starts a check that failed
        ...{ ...RETRIES, attempts: 12 },
        ...{ removeOnComplete: true, removeOnFail: true },
      },
    });
  }

  static getInstance(grpcSdk?: ConduitGrpcSdk) {
    if (QueueController._instance) return QueueController._instance;
    if (grpcSdk) {
      return (QueueController._instance = new QueueController(grpcSdk));
    }
    throw new Error('No grpcSdk instance provided!');
  }

  initializeRelationIndexQueue() {
    return new Queue('authorization-index-queue', {
      connection: this.redisConnection,
      defaultJobOptions: RETRIES,
    });
  }

  initializeConnectionQueue() {
    return new Queue('authorization-connection-queue', {
      connection: this.redisConnection,
      defaultJobOptions: RETRIES,
    });
  }

  addRelationIndexWorker() {
    const processorFile = path.normalize(
      path.join(__dirname, '../jobs', 'constructRelationIndex.js'),
    );
    const worker = new Worker('authorization-index-queue', processorFile, {
      concurrency: 5,
      connection: this.redisConnection,
      ...STALLS,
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
    const processorFile = path.normalize(
      path.join(__dirname, '../jobs', 'processPossibleConnections.js'),
    );
    const worker = new Worker('authorization-connection-queue', processorFile, {
      concurrency: 5,
      connection: this.redisConnection,
      ...STALLS,
      removeOnComplete: {
        age: 3600,
        count: 1000,
      },
      removeOnFail: {
        age: 24 * 3600,
      },
      // autorun: true,
    });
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

  /** Not sandboxed: it mostly waits for the database. False if there is one already. */
  addCheckWorker(check: (data: CheckIndexData) => Promise<void>) {
    if (this.checkWorker) return false;
    this.checkWorker = new Worker(
      'authorization-check-queue',
      (job: Job<CheckIndexData>) => check(job.data),
      { connection: this.redisConnection, ...STALLS },
    );
    this.checkWorker.on('error', error => ConduitGrpcSdk.Logger.error(error));
    this.checkWorker.on('failed', (_, error) => {
      ConduitGrpcSdk.Logger.error(`Index check failed:`);
      ConduitGrpcSdk.Logger.error(error);
    });
    return true;
  }

  /**
   * Finishes a revocation that failed. It waits for no index jobs, as only what belongs to
   * these relations is deleted, and is repeated like a check.
   */
  async addRemovalJobs(relations: RelationOf[]) {
    for (let i = 0; i < relations.length; i += REMOVALS_PER_JOB) {
      await this.addCheckJob({ removed: relations.slice(i, i + REMOVALS_PER_JOB) });
    }
  }

  addCheckJob(data: CheckIndexData, options: { delay?: number; jobId?: string } = {}) {
    return this.checkQueue.add('check', data, options);
  }

  /** Stored before the change that it is for; `run` starts it afterwards. */
  async prepareCheck(data: CheckIndexData) {
    const job = await this.addCheckJob(data, { delay: CHECK_DELAY_MS });
    return {
      // it has run already if the change took that long
      run: () => job.promote().catch(() => this.addCheckJob(data)),
      cancel: () => job.remove().catch(() => {}),
    };
  }

  /** One for all instances that start together. */
  async addStartCheck() {
    // One that runs already may have passed the rows that this instance left behind.
    if ((await this.checkQueue.getJobState('start')) === 'active') {
      await this.addLaterCheck();
    }
    return this.addCheckJob({ full: true, keep: true }, { jobId: 'start' });
  }

  /**
   * For what stopped or failed halfway: rows that were not checked, or not deleted.
   * However often that happens, one check follows every `CHECK_DELAY_MS`.
   */
  addLaterCheck() {
    const period = Math.floor(Date.now() / CHECK_DELAY_MS);
    return this.addCheckJob(
      { full: true, keep: true },
      { jobId: `later-${period}`, delay: CHECK_DELAY_MS },
    );
  }

  /**
   * How many steps the index jobs have left, 0 if there are none. The first ones add the
   * second ones before they end, so they are read first and count twice.
   */
  async indexingSteps() {
    const [first, second] = [this.authorizationQueue, this.connectionQueue].map(
      queue => () => queue.getJobCountByTypes('wait', 'prioritized', 'active', 'delayed'),
    );
    return 2 * (await first()) + (await second());
  }

  /** Whether a job waits that reads the index. Those that finish a revocation do not. */
  async hasWaitingCheck() {
    const waiting: Job<CheckIndexData>[] = await this.checkQueue.getWaiting();
    return waiting.some(job => job && !job.data.removed);
  }

  async addRelationIndexJob(relations: RelationOf[], inBackground = false) {
    if (!relations.length) {
      throw new GrpcError(
        status.INVALID_ARGUMENT,
        'Missing relations (subject, relation, object)',
      );
    }
    await this.authorizationQueue.addBulk(
      relations.map(r => {
        return {
          name: randomUUID(),
          data: {
            relation: r,
          },
          ...(inBackground ? { opts: BACKGROUND } : {}),
        };
      }),
    );
  }

  async addPossibleConnectionJob(
    object: string,
    subject: string,
    relation: string,
    relatedPermissions: { [key: string]: string[] },
    achievedPermissions: string[],
    inBackground = false,
  ) {
    await this.connectionQueue.add(
      randomUUID(),
      {
        object,
        subject,
        relation,
        relatedPermissions,
        achievedPermissions,
      },
      inBackground ? BACKGROUND : {},
    );
  }

  async waitForIdle() {
    let waitingCount = await this.authorizationQueue.count();
    while (waitingCount > 0) {
      await sleep(1000);
      waitingCount = await this.authorizationQueue.count();
    }
    return;
  }
}

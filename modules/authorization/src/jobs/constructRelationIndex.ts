import { Job, Processor } from 'bullmq';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { IndexController } from '../controllers/index.controller.js';
import { QueueController } from '../controllers/queue.controller.js';
import { RelationsController } from '../controllers/relations.controller.js';
import { RuleCache } from '../controllers/cache.controller.js';
import { ResourceDefinition } from '../models/index.js';
import { Definitions, DefinitionVersions, Relation } from '../utils/relationPaths.js';

/** Every row is compared with the definitions; with a `resource`, that one has changed. */
type CheckRowsData = {
  /** From before the change: types that differ since then are indexed again. */
  versions: DefinitionVersions;
  resource?: string;
  deleted?: boolean;
  /** The rows are compared with the stored relations, too. */
  relations?: boolean;
};

export type ConstructRelationIndexWorkerData = { relation: Relation } | CheckRowsData;

async function checkRows(
  { versions, resource, deleted, relations }: CheckRowsData,
  retried: boolean,
) {
  const indexController = IndexController.getInstance();
  if (resource && deleted) {
    const definedAgain = await ResourceDefinition.getInstance().findOne(
      { name: resource },
      { readPreference: 'primary' },
    );
    if (!definedAgain) await RelationsController.getInstance().removeResource(resource);
    await indexController.removeActors(resource);
  }
  if (relations) {
    await indexController.correctRelations();
    await indexController.removeActors();
  }
  // An earlier run may have stopped after it deleted rows that a new definition gives.
  if (resource || retried) {
    for (const [type, version] of Object.entries(await Definitions.versions())) {
      // the given one in any case: an import can keep its version, and MariaDB its time
      if (type === resource || versions[type] !== version) {
        await indexController.reIndexResource(type);
      }
    }
  }
  await indexController.checkRows(
    relations ? {} : deleted ? { type: resource } : undefined,
  );
  if (resource && !deleted) await QueueController.getInstance().addRowCheck('later');
}

export function createConstructRelationIndexProcessor(
  grpcSdk: ConduitGrpcSdk,
): Processor<ConstructRelationIndexWorkerData> {
  return async (job: Job<ConstructRelationIndexWorkerData>) => {
    if (!('relation' in job.data)) return checkRows(job.data, job.attemptsStarted > 1);
    const indexController = IndexController.getInstance();
    const { subject, relation, object } = job.data.relation;
    // the relation may have been deleted while the job was waiting
    const stored = await indexController.findStored(subject, relation, object);
    if (stored) {
      await indexController.constructRelationIndex(
        stored.subject,
        stored.relation,
        stored.object,
      );
    } else {
      await indexController.settleRemoval([{ subject, relation, object }]);
    }
    await RuleCache.invalidateSubject(grpcSdk, subject);
  };
}

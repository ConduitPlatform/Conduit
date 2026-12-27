import { Job, Processor } from 'bullmq';
import { IndexController } from '../controllers/index.controller.js';
import { BATCH_SIZE, createMissingRows, uniqueRows } from '../utils/objectIndexRows.js';
import { computeRelationTuple } from '../utils/index.js';
import { rowsThrough } from '../utils/relationPaths.js';

export type ProcessPossibleConnectionsWorkerData = {
  object: string;
  subject: string;
  relation: string;
  // Read only by versions up to 0.17.0-alpha.14, which may take this job during an upgrade.
  relatedPermissions: { [key: string]: string[] };
  achievedPermissions: string[];
};

/** Writes the rows of every access that is inherited through one relation. */
export function createProcessPossibleConnectionsProcessor(): Processor<ProcessPossibleConnectionsWorkerData> {
  return async (job: Job<ProcessPossibleConnectionsWorkerData>) => {
    const indexController = IndexController.getInstance();
    const { data } = job;
    const own = await indexController.findStored(
      data.subject,
      data.relation,
      data.object,
    );
    if (!own) {
      const { subject, relation, object } = data;
      return indexController.settleRemoval([{ subject, relation, object }]);
    }
    const { subject, relation, object } = own;
    // An earlier run may have stopped between writing rows and checking them.
    if (job.attemptsStarted > 1) {
      await indexController.recheckRows(subject, relation, object);
    }
    // Relations that were deleted after they were read here
    const gone = new Set<string>();
    for await (const computed of rowsThrough(own, BATCH_SIZE)) {
      const rows = uniqueRows(computed).filter(
        ({ inheritanceTree }) => !inheritanceTree?.some(tuple => gone.has(tuple)),
      );
      await createMissingRows(rows);
      // All of them, as a run that wrote the others may not have got to its own check.
      for (const tuple of await indexController.removeUnbacked(rows)) gone.add(tuple);
      if (gone.has(computeRelationTuple(subject, relation, object))) return;
      await indexController.removeOutdated(rows);
    }
  };
}

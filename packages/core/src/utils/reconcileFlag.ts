export const REMOTE_RECONCILE_MAX_AGE_MS = 15_000;

/**
 * A `reconciling` flag raised by another core is only trusted for a while: the
 * matching `reconcile-done` can be lost (that core was killed mid-reconcile, or the bus
 * dropped messages during a Redis failover) and would block this core forever.
 * A reconcile run by this core keeps its own flag.
 */
export function isRemoteReconcileStale(input: {
  localReconciling: boolean;
  remoteSince: number | undefined;
  now: number;
  maxAgeMs?: number;
}) {
  if (input.localReconciling || input.remoteSince === undefined) return false;
  return input.now - input.remoteSince >= (input.maxAgeMs ?? REMOTE_RECONCILE_MAX_AGE_MS);
}

/**
 * Core asks on the bus (`core:replay-requested`, payload: a random id of that request)
 * that modules announce their config schema and admin routes again: its shared state
 * lost or went back on registrations, and the modules know the newest ones. Modules
 * re-register with core only after a new core instance id, so nothing else tells them.
 * Cores of earlier versions never publish it. Pure on purpose (tested without the rest
 * of the package).
 */
export const CORE_REPLAY_REQUESTED_CHANNEL = 'core:replay-requested';

export function createCoreReplayRequestedHandler(deps: {
  isShuttingDown: () => boolean;
  /** before the module registered with core, its startup announces everything itself */
  isRegistered: () => boolean;
  trigger: () => void;
  /** how many request ids are remembered */
  maxSeen?: number;
}): (message: string) => void {
  const max = deps.maxSeen ?? 16;
  const seen: string[] = [];
  return message => {
    if (deps.isShuttingDown() || !deps.isRegistered()) return;
    const id = typeof message === 'string' ? message.trim() : '';
    // an id-less message cannot be told from a repeat: announce, the scheduler debounces
    if (id) {
      if (seen.includes(id)) return;
      seen.push(id);
      while (seen.length > max) seen.shift();
    }
    deps.trigger();
  };
}

/**
 * The router announces on the bus (`router:started`, payload: a random id of that router
 * process) that it finished recovering and takes route registrations. Modules that
 * registered client routes announce them again, once per router instance. Pure on
 * purpose (tested without the rest of the package).
 */
export const ROUTER_STARTED_CHANNEL = 'router:started';

export function createRouterStartedHandler(deps: {
  /** the router module has nothing to announce to itself */
  isRouter: boolean;
  isShuttingDown: () => boolean;
  hasClientRoutes: () => boolean;
  trigger: () => void;
  /** how many router instance ids are remembered */
  maxSeen?: number;
}): (message: string) => void {
  const max = deps.maxSeen ?? 16;
  const seen: string[] = [];
  return message => {
    if (deps.isRouter || deps.isShuttingDown()) return;
    const id = typeof message === 'string' ? message.trim() : '';
    // an id-less message cannot be told from a repeat: announce, the scheduler debounces
    if (id) {
      if (seen.includes(id)) return;
      seen.push(id);
      while (seen.length > max) seen.shift();
    }
    if (!deps.hasClientRoutes()) return;
    deps.trigger();
  };
}

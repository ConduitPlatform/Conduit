// Numeric values of grpc.health.v1 ServingStatus (same as the sdk's HealthCheckStatus).
export const ServingStatus = {
  UNKNOWN: 0,
  SERVING: 1,
  NOT_SERVING: 2,
  SERVICE_UNKNOWN: 3,
} as const;

export const LIVENESS_SERVICE = 'liveness';
export const READINESS_SERVICE = 'readiness';

export interface ModuleLifecycleFlags {
  /** Registered with core: the module's gRPC services can be called. */
  registered: boolean;
  shuttingDown: boolean;
}

/**
 * Deliberately independent of `active`, peers and config: core's admin API calls
 * `setConfig` to (re)activate an inactive module, so it must stay reachable.
 */
export function isModuleReady(flags: ModuleLifecycleFlags): boolean {
  return flags.registered && !flags.shuttingDown;
}

/**
 * Status for a health request.
 * `liveness` and `readiness` are for orchestrator probes; core only ever asks for `""`,
 * which keeps the module's functional state during shutdown.
 */
export function resolveHealthStatus(args: {
  service: string;
  /** the module's own proto service name, also answered like `""` */
  ownServiceName?: string;
  /** the module's own functional state, what `""` reports once registered */
  functionalState: number;
  flags: ModuleLifecycleFlags;
}): number {
  const { service, ownServiceName, functionalState, flags } = args;
  if (service === LIVENESS_SERVICE) return ServingStatus.SERVING;
  if (service === READINESS_SERVICE) {
    return isModuleReady(flags) ? ServingStatus.SERVING : ServingStatus.NOT_SERVING;
  }
  const name = service.substring(service.indexOf('.') + 1);
  if (name && name !== ownServiceName) return ServingStatus.SERVICE_UNKNOWN;
  // Not NOT_SERVING while shutting down: older cores mark a module down on one non-SERVING ""
  // check, which would flap it on every rolling update. Only `readiness` signals the drain.
  if (!flags.registered) return ServingStatus.UNKNOWN;
  return functionalState;
}

/**
 * Why the module's own (non-health) RPCs must not be served right now, or undefined.
 * Callers answer UNAVAILABLE, which clients retry (UNIMPLEMENTED is not retried).
 * Startup only: during shutdown calls are still served (a round_robin client keeps using a
 * backend that answers UNAVAILABLE at application level, so refusing would only fail
 * requests); the server's GOAWAY on tryShutdown is what moves clients away.
 */
export function callRejectionMessage(
  moduleName: string,
  flags: ModuleLifecycleFlags,
): string | undefined {
  if (!flags.registered) return `Module ${moduleName} is starting and not ready yet`;
  return undefined;
}

// grpc.health.v1 statuses
const UNKNOWN = 0;
const SERVING = 1;
const NOT_SERVING = 2;
const SERVICE_UNKNOWN = 3;

const CORE_SERVICES = ['Config', 'Admin'];

/**
 * Core's answers per health name. `""` (what modules wait for in connectToCore) and
 * "readiness" become SERVING together, once bootstrap and registry recovery are done;
 * "liveness" is SERVING as long as the server answers at all. Unknown names are
 * SERVICE_UNKNOWN. Once shutdown began, "readiness" is NOT_SERVING (the pod leaves the
 * Service while calls are still answered); `""` is deliberately unchanged, because older
 * modules and SDKs watch it to decide whether core is healthy and would otherwise start
 * reconnecting to a core that still serves them.
 */
export function coreHealthStatus(
  service: string,
  state: { ready: boolean; bootstrapState: number; shuttingDown?: boolean },
) {
  service = service.replace('conduit.core.', '');
  if (service === 'liveness') return SERVING;
  if (service === 'readiness') {
    if (state.shuttingDown) return NOT_SERVING;
    return state.ready ? SERVING : UNKNOWN;
  }
  if (service && !CORE_SERVICES.includes(service)) return SERVICE_UNKNOWN;
  return state.bootstrapState;
}

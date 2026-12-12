// grpc.health.v1 statuses
const UNKNOWN = 0;
const SERVING = 1;
const SERVICE_UNKNOWN = 3;

const CORE_SERVICES = ['Config', 'Admin'];

/**
 * Core's answers per health name. `""` (what modules wait for in connectToCore) and
 * "readiness" become SERVING together, once bootstrap and registry recovery are done;
 * "liveness" is SERVING as long as the server answers at all. Unknown names are
 * SERVICE_UNKNOWN.
 */
export function coreHealthStatus(
  service: string,
  state: { ready: boolean; bootstrapState: number },
) {
  service = service.replace('conduit.core.', '');
  if (service === 'liveness') return SERVING;
  if (service === 'readiness') return state.ready ? SERVING : UNKNOWN;
  if (service && !CORE_SERVICES.includes(service)) return SERVICE_UNKNOWN;
  return state.bootstrapState;
}

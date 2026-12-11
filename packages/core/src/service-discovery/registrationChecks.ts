import { HealthCheckStatus } from '@conduitplatform/grpc-sdk';

/** Whether the verified caller module (set from the gRPC token) is the module named in the request. */
export function callerOwnsModule(
  call: { metadata?: { get(key: string): unknown[] } },
  requestName: unknown,
) {
  const callerName = call.metadata?.get('module-name')?.[0];
  return (
    typeof callerName === 'string' && callerName !== '' && callerName === requestName
  );
}

export function isValidHealthStatus(value: unknown) {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= HealthCheckStatus.UNKNOWN &&
    value <= HealthCheckStatus.NOT_SERVING
  );
}

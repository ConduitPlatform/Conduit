// Largest delay Node timers (and grpc-js, which treats 2^31-1 as "unlimited") handle correctly.
const MAX_TIMER_MS = 2_147_483_646;

/**
 * Parses a non-negative integer from an env value. Anything else (unset, empty,
 * non-numeric, negative, fractional) yields the fallback so a typo never breaks startup.
 */
export function parseNonNegativeIntEnv(
  raw: string | undefined,
  fallback: number,
  max: number = MAX_TIMER_MS,
): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) return fallback;
  return Math.min(value, max);
}
export const DEFAULT_MAX_CONNECTION_AGE_MS = 300_000;
// Database transaction streams may run for 60s, so they must outlive a connection reaching its age.
export const DEFAULT_MAX_CONNECTION_AGE_GRACE_MS = 90_000;
// Below this, clients would reconnect (and re-resolve DNS) in a tight loop.
export const MIN_MAX_CONNECTION_AGE_MS = 10_000;

/**
 * grpc-js clients only re-resolve DNS when a connection drops, so without a bounded
 * connection age a client channel never discovers replicas added behind a headless
 * Service. `GRPC_MAX_CONNECTION_AGE_MS=0` disables the limit; other values below
 * MIN_MAX_CONNECTION_AGE_MS are raised to it (`warn` is told once). `defaultAgeMs` applies
 * when the env var is unset or invalid (core passes 0: its connections are not cut by default). A grace of 0 cuts
 * streams immediately when the age is reached.
 */
export function connectionAgeOptions(
  env: Record<string, string | undefined>,
  warn?: (msg: string) => void,
  defaultAgeMs: number = DEFAULT_MAX_CONNECTION_AGE_MS,
): Record<string, number> {
  let age = parseNonNegativeIntEnv(env.GRPC_MAX_CONNECTION_AGE_MS, defaultAgeMs);
  if (age === 0) return {};
  if (age < MIN_MAX_CONNECTION_AGE_MS) {
    warn?.(
      `GRPC_MAX_CONNECTION_AGE_MS=${age} is below the minimum, using ${MIN_MAX_CONNECTION_AGE_MS}`,
    );
    age = MIN_MAX_CONNECTION_AGE_MS;
  }
  return {
    'grpc.max_connection_age_ms': age,
    'grpc.max_connection_age_grace_ms': parseNonNegativeIntEnv(
      env.GRPC_MAX_CONNECTION_AGE_GRACE_MS,
      DEFAULT_MAX_CONNECTION_AGE_GRACE_MS,
    ),
  };
}

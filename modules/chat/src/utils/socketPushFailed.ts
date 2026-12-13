import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';

const WARN_EVERY_MS = 10_000;
let lastWarnedAt = 0;

// Socket pushes are fire-and-forget: a failure must not become an unhandled rejection.
// Warnings are rate-limited so an unavailable router does not flood the log.
export function socketPushFailed(err: unknown) {
  const now = Date.now();
  if (now - lastWarnedAt < WARN_EVERY_MS) return;
  lastWarnedAt = now;
  ConduitGrpcSdk.Logger.warn(
    `Socket push to the router failed: ${(err as Error)?.message ?? err} (repeats suppressed for 10s)`,
  );
}

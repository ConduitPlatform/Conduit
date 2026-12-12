import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';

const WARN_EVERY_MS = 10_000;
let lastWarnedAt = 0;

/**
 * Pushes to the router's sockets are fire-and-forget notifications: the router being
 * away must not become an unhandled rejection (which ends the process), and a burst of
 * failed pushes is one log line.
 */
export function socketPushFailed(err: unknown) {
  const now = Date.now();
  if (now - lastWarnedAt < WARN_EVERY_MS) return;
  lastWarnedAt = now;
  ConduitGrpcSdk.Logger.warn(
    `Socket push to the router failed (further failures are not logged for ${
      WARN_EVERY_MS / 1000
    }s): ${(err as Error)?.message ?? err}`,
  );
}

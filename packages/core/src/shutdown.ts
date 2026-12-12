import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import {
  createShutdownController,
  parseNonNegativeIntEnv,
} from '@conduitplatform/module-tools';
import type { GrpcServer } from './GrpcServer.js';
import { buildCoreShutdownDeps } from './utils/coreShutdown.js';

const QUIT_BOUND_MS = 1000;

type Quittable = { quit(): Promise<unknown>; disconnect(): void };

/** Graceful quit, bounded: quit() never settles while Redis is down. */
async function quitBounded(client: Quittable | undefined) {
  if (!client) return;
  const timeout = new Promise(resolve => setTimeout(resolve, QUIT_BOUND_MS).unref());
  try {
    await Promise.race([client.quit(), timeout]);
  } catch {
    // disconnected below
  } finally {
    client.disconnect();
  }
}

/** The bus connections and the state connection, the last thing to go. */
async function quitRedis(sdk: ConduitGrpcSdk | undefined) {
  if (!sdk) return;
  sdk.bus?.quit();
  // StateManager has no public quit (it quits on process exit only), and Redlock uses
  // the same client; at this point nothing else is running on it
  const stateClient = (sdk.state as unknown as { redisClient?: Quittable } | null)
    ?.redisClient;
  await quitBounded(stateClient);
}

/**
 * SIGTERM/SIGINT for core: see utils/coreShutdown.ts for the sequence. Not covered by
 * unit tests (it only wires real objects); the decisions are.
 */
export function installShutdownHandlers(grpcServer: GrpcServer) {
  const controller = createShutdownController(
    buildCoreShutdownDeps({
      markShuttingDown: () => grpcServer.beginShutdown(),
      isReady: () => grpcServer.isReady(),
      stopBackground: () => grpcServer.stopBackground(),
      tryShutdownGrpc: () => grpcServer.tryShutdownGrpc(),
      forceShutdownGrpc: () => grpcServer.forceShutdownGrpc(),
      closeHttp: budgetMs => grpcServer.closeHttp(budgetMs),
      quitRedis: () => quitRedis(grpcServer.sdk),
      drainMs: parseNonNegativeIntEnv(process.env.SHUTDOWN_DRAIN_MS, 5000),
      timeoutMs: parseNonNegativeIntEnv(process.env.SHUTDOWN_TIMEOUT_MS, 15000),
      isInteractive: () => Boolean(process.stdin.isTTY),
      sleep: ms =>
        new Promise<void>(resolve => {
          setTimeout(resolve, ms).unref();
        }),
      now: () => Date.now(),
      exit: code => process.exit(code),
      log: {
        warn: msg => ConduitGrpcSdk.Logger.warn(msg),
        error: msg => ConduitGrpcSdk.Logger.error(msg),
      },
    }),
  );
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      ConduitGrpcSdk.Logger.log(`Received ${signal}`);
      void controller.handleSignal(signal);
    });
  }
}

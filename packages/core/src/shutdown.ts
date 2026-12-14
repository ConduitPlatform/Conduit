import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import {
  createShutdownController,
  parseNonNegativeIntEnv,
} from '@conduitplatform/module-tools';
import type { GrpcServer } from './GrpcServer.js';
import { buildCoreShutdownDeps } from './utils/coreShutdown.js';

const QUIT_BOUND_MS = 1000;

/** The bus connections and the state connection, the last thing to go. */
async function quitRedis(sdk: ConduitGrpcSdk | undefined) {
  if (!sdk) return;
  sdk.bus?.quit();
  // Redlock uses the state client too; at this point nothing else is running on it
  await sdk.state?.quit(QUIT_BOUND_MS);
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

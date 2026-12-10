export function assertGrpcKeyConfigured(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== 'production') return;
  if (env.GRPC_KEY?.trim()) return;
  throw new Error(
    'GRPC_KEY must be set when NODE_ENV is production. Generate one with: openssl rand -hex 32',
  );
}

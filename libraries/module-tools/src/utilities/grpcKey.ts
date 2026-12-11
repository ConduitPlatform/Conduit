export function assertGrpcKeyConfigured(env: NodeJS.ProcessEnv = process.env): void {
  if (env.GRPC_KEY?.trim()) return;
  throw new Error('GRPC_KEY must be set. Generate one with: openssl rand -hex 32');
}

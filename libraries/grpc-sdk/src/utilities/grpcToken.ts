import { createDecoder, createSigner } from 'fast-jwt';

const TOKEN_TTL_SECONDS = 300;

const decode = createDecoder();
const cache = new Map<string, { token: string; exp: number }>();
let lastSeed: { seed: string; moduleName: unknown } | undefined;

export function signGrpcToken(moduleName: string, key: string) {
  return createSigner({ key, expiresIn: TOKEN_TTL_SECONDS * 1000 })({ moduleName });
}

/** Re-signs the seed token's module from GRPC_KEY once less than half of the TTL remains. */
export function refreshGrpcToken(seed: string | undefined) {
  const key = process.env.GRPC_KEY;
  if (!seed || !key) return seed;
  if (lastSeed?.seed !== seed) {
    let moduleName: unknown;
    try {
      moduleName = decode(seed).moduleName;
    } catch {
      return seed;
    }
    lastSeed = { seed, moduleName };
  }
  const { moduleName } = lastSeed;
  if (typeof moduleName !== 'string') return seed;
  const now = Date.now() / 1000;
  const cached = cache.get(moduleName);
  if (cached && cached.exp - now >= TOKEN_TTL_SECONDS / 2) return cached.token;
  const token = signGrpcToken(moduleName, key);
  cache.set(moduleName, { token, exp: now + TOKEN_TTL_SECONDS });
  return token;
}

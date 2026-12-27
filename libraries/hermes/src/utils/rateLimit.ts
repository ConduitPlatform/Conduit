// INCR and EXPIRE in one step: when EXPIRE ran separately and failed, the counter had no
// TTL and the client stayed blocked forever. The TTL check also repairs keys left that
// way by earlier versions. ioredis applies its keyPrefix to the KEYS of eval itself.
export const RATE_LIMIT_INCR_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 or redis.call('TTL', KEYS[1]) < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return count
`;

export interface EvalClient {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

/** Resolves the request count in the current window, or null when Redis gave no usable number. */
export async function incrementRateLimit(
  client: EvalClient,
  key: string,
  windowSeconds: number,
): Promise<number | null> {
  const result = await client.eval(RATE_LIMIT_INCR_SCRIPT, 1, key, windowSeconds);
  return typeof result === 'number' && result > 0 ? result : null;
}

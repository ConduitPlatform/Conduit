import type { UploadNonceStore } from './index.js';

/** The subset of the redis client the nonce store uses. */
export interface RedisNoncePort {
  set(
    key: string,
    value: string,
    expiryMode: 'PX',
    ttlMs: number,
    setMode: 'NX',
  ): Promise<unknown>;
  del(key: string): Promise<unknown>;
}

const KEY_PREFIX = 'storage:uploadNonce:';

/** Single-use upload nonces shared by every replica through redis. */
export class RedisUploadNonceStore implements UploadNonceStore {
  constructor(private readonly client: RedisNoncePort) {}

  async consume(nonce: string, ttlMs: number): Promise<boolean> {
    // a minimum lifetime keeps an already expired url from being reusable
    const ttl = Math.max(1, Math.ceil(ttlMs));
    const result = await this.client.set(KEY_PREFIX + nonce, '1', 'PX', ttl, 'NX');
    return result === 'OK';
  }

  async release(nonce: string): Promise<void> {
    await this.client.del(KEY_PREFIX + nonce);
  }
}

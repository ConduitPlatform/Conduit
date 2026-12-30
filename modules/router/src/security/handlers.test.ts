import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import { CaptchaValidator } from './handlers/captcha-validation/index.js';
import { RateLimiter } from './handlers/rate-limiter/index.js';

(ConduitGrpcSdk as any)._Logger = { error: () => {}, info: () => {}, log: () => {} };

describe('rate limiter', () => {
  const redis = {
    incr: (_key: string, callback: (e: null, n: number) => void) =>
      setImmediate(callback, null, 1),
    expire: () => Promise.reject(new Error('redis unavailable')),
  };

  async function calls(method: string) {
    ConfigController.getInstance().config = {
      rateLimit: { maxRequests: 10, resetInterval: 1 },
    };
    const { limiter } = new RateLimiter({
      redisManager: { getClient: () => redis },
    } as unknown as ConduitGrpcSdk);
    let count = 0;
    limiter({ method, headers: {}, ip: 'ip' }, {}, () => count++);
    await new Promise(resolve => setTimeout(resolve, 20));
    return count;
  }

  it('calls next once for OPTIONS', async () => {
    assert.equal(await calls('OPTIONS'), 1);
  });

  it('continues when the expiry cannot be set', async () => {
    assert.equal(await calls('GET'), 1);
  });
});

describe('captcha validation', () => {
  async function outcome(
    validator: CaptchaValidator,
    provider: string,
    captchaToken: unknown,
  ) {
    ConfigController.getInstance().config = {
      captcha: { enabled: true, provider, secretKey: 'key' },
    };
    const req = { body: { captchaToken }, conduit: {} as { captcha?: string } };
    let count = 0;
    await validator.middleware(req as any, {} as any, () => count++);
    assert.equal(count, 1);
    return req.conduit.captcha;
  }

  it('fails the check when verification rejects', async () => {
    const validator = new CaptchaValidator({} as ConduitGrpcSdk);
    validator.turnstileVerify = async () => {
      throw new SyntaxError('Unexpected token');
    };
    assert.equal(await outcome(validator, 'turnstile', 'token'), 'failed');
  });

  it('fails the check for a malformed token', async () => {
    const validator = new CaptchaValidator({} as ConduitGrpcSdk);
    assert.equal(await outcome(validator, 'recaptcha', { toString: 1 }), 'failed');
  });
});

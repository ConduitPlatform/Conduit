import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createDecoder, createSigner, createVerifier } from 'fast-jwt';
import { refreshGrpcToken, signGrpcToken } from './grpcToken.ts';

const KEY = 'test-grpc-key';
const originalKey = process.env.GRPC_KEY;
const decode = createDecoder();
const verify = createVerifier({ key: KEY });

beforeEach(() => {
  process.env.GRPC_KEY = KEY;
});

afterEach(() => {
  if (originalKey === undefined) delete process.env.GRPC_KEY;
  else process.env.GRPC_KEY = originalKey;
});

describe('signGrpcToken', () => {
  it('signs an expiring token for the module', () => {
    const token = signGrpcToken('database', KEY);
    const payload = decode(token);
    assert.equal(payload.moduleName, 'database');
    assert.equal(payload.exp - payload.iat, 300);
    assert.equal(verify(token).moduleName, 'database');
  });
});

describe('refreshGrpcToken', () => {
  it('returns undefined for an undefined seed', () => {
    assert.equal(refreshGrpcToken(undefined), undefined);
  });

  it('returns the seed unchanged when GRPC_KEY is unset', () => {
    const seed = signGrpcToken('unset', KEY);
    delete process.env.GRPC_KEY;
    assert.equal(refreshGrpcToken(seed), seed);
  });

  it('caches the token per module', () => {
    const first = refreshGrpcToken(signGrpcToken('cached', KEY));
    assert.equal(refreshGrpcToken(signGrpcToken('cached', KEY)), first);
    assert.equal(decode(first as string).moduleName, 'cached');
    assert.notEqual(refreshGrpcToken(signGrpcToken('other', KEY)), first);
  });

  it('re-signs a stale seed with a valid token', () => {
    const iat = Math.floor(Date.now() / 1000) - 290;
    const stale = createSigner({ key: KEY, expiresIn: 300_000 })({
      moduleName: 'stale',
      iat,
    });
    const refreshed = refreshGrpcToken(stale) as string;
    assert.notEqual(refreshed, stale);
    assert.equal(verify(refreshed).moduleName, 'stale');
  });

  it('re-signs when less than half of the lifetime remains', t => {
    const first = refreshGrpcToken(signGrpcToken('expiring', KEY)) as string;
    const realNow = Date.now;
    t.after(() => {
      Date.now = realNow;
    });
    Date.now = () => realNow() + 155 * 1000;
    const second = refreshGrpcToken(signGrpcToken('expiring', KEY)) as string;
    assert.notEqual(second, first);
    assert.ok(decode(second).exp > decode(first).exp);
  });
});

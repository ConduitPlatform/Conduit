import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { assertGrpcKeyConfigured } from './grpcKey.ts';

describe('assertGrpcKeyConfigured', () => {
  it('throws in production when GRPC_KEY is missing', () => {
    assert.throws(
      () => assertGrpcKeyConfigured({ NODE_ENV: 'production' }),
      /GRPC_KEY must be set/,
    );
  });

  it('throws in production when GRPC_KEY is empty or whitespace', () => {
    assert.throws(() =>
      assertGrpcKeyConfigured({ NODE_ENV: 'production', GRPC_KEY: '' }),
    );
    assert.throws(() =>
      assertGrpcKeyConfigured({ NODE_ENV: 'production', GRPC_KEY: '   ' }),
    );
  });

  it('passes in production when GRPC_KEY is set', () => {
    assert.doesNotThrow(() =>
      assertGrpcKeyConfigured({ NODE_ENV: 'production', GRPC_KEY: 'secret' }),
    );
  });

  it('passes outside production without GRPC_KEY', () => {
    assert.doesNotThrow(() => assertGrpcKeyConfigured({ NODE_ENV: 'development' }));
    assert.doesNotThrow(() => assertGrpcKeyConfigured({}));
  });
});

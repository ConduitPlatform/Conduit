import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ParsedRouterRequest } from '@conduitplatform/grpc-sdk';
import { status } from '@grpc/grpc-js';
import { denyAnonymousMiddleware } from './middleware.js';

const call = (context: Record<string, unknown>) =>
  ({ request: { context } }) as unknown as ParsedRouterRequest;

const codeOf = (e: unknown) => (e as { code?: number }).code;

describe('denyAnonymousMiddleware', () => {
  it('answers UNAUTHENTICATED, not a TypeError, when optional auth left no user', async () => {
    await assert.rejects(denyAnonymousMiddleware(call({})), e => {
      assert.equal(codeOf(e), status.UNAUTHENTICATED);
      return true;
    });
  });

  it('denies anonymous users with PERMISSION_DENIED', async () => {
    await assert.rejects(
      denyAnonymousMiddleware(call({ user: { isAnonymous: true } })),
      e => codeOf(e) === status.PERMISSION_DENIED,
    );
  });

  it('lets regular users through', async () => {
    assert.deepEqual(
      await denyAnonymousMiddleware(call({ user: { isAnonymous: false } })),
      {},
    );
  });
});

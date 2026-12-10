import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Metadata, status } from '@grpc/grpc-js';
import { createSigner } from 'fast-jwt';
import { wrapGrpcFunctions } from '../../dist/index.esm.js';

const KEY = 'test-grpc-key';
const originalKey = process.env.GRPC_KEY;

afterEach(() => {
  if (originalKey === undefined) delete process.env.GRPC_KEY;
  else process.env.GRPC_KEY = originalKey;
});

function wrap(grpcKey: string | undefined, noAuth = false) {
  if (grpcKey === undefined) delete process.env.GRPC_KEY;
  else process.env.GRPC_KEY = grpcKey;
  const seen: { called: boolean; moduleName?: unknown[] } = { called: false };
  const wrapped = wrapGrpcFunctions(
    {
      handler: (call: { metadata: Metadata }, callback: (err: unknown) => void) => {
        seen.called = true;
        seen.moduleName = call.metadata.get('module-name');
        callback(null);
      },
    },
    () => {},
    noAuth,
  );
  const invoke = (metadata: Metadata) => {
    let error: { code: number } | null = null;
    wrapped.handler({ metadata }, (err: { code: number } | null) => (error = err));
    return error as { code: number } | null;
  };
  return { seen, invoke };
}

function metadataWith(entries: Record<string, string>) {
  const metadata = new Metadata();
  for (const [key, value] of Object.entries(entries)) metadata.set(key, value);
  return metadata;
}

describe('wrapGrpcFunctions module-name handling', () => {
  it('strips client-sent module-name when GRPC_KEY is unset', () => {
    const { seen, invoke } = wrap(undefined);
    assert.equal(invoke(metadataWith({ 'module-name': 'other' })), null);
    assert.equal(seen.called, true);
    assert.deepEqual(seen.moduleName, []);
  });

  it('sets module-name from a verified grpc-token', () => {
    const { seen, invoke } = wrap(KEY);
    const token = createSigner({ key: KEY })({ moduleName: 'database' });
    const error = invoke(metadataWith({ 'grpc-token': token, 'module-name': 'other' }));
    assert.equal(error, null);
    assert.deepEqual(seen.moduleName, ['database']);
  });

  it('rejects a missing grpc-token without calling the handler', () => {
    const { seen, invoke } = wrap(KEY);
    const error = invoke(metadataWith({ 'module-name': 'database' }));
    assert.equal(error?.code, status.PERMISSION_DENIED);
    assert.equal(seen.called, false);
  });

  it('rejects a grpc-token signed with another key without calling the handler', () => {
    const { seen, invoke } = wrap(KEY);
    const token = createSigner({ key: 'other-key' })({ moduleName: 'database' });
    const error = invoke(metadataWith({ 'grpc-token': token }));
    assert.equal(error?.code, status.PERMISSION_DENIED);
    assert.equal(seen.called, false);
  });

  it('strips module-name on noAuth services even when GRPC_KEY is set', () => {
    const { seen, invoke } = wrap(KEY, true);
    assert.equal(invoke(metadataWith({ 'module-name': 'database' })), null);
    assert.equal(seen.called, true);
    assert.deepEqual(seen.moduleName, []);
  });
});

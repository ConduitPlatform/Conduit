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
  it('strips client-sent module-name on noAuth services when GRPC_KEY is unset', () => {
    const { seen, invoke } = wrap(undefined, true);
    assert.equal(invoke(metadataWith({ 'module-name': 'other' })), null);
    assert.equal(seen.called, true);
    assert.deepEqual(seen.moduleName, []);
  });

  it('rejects calls without calling the handler when GRPC_KEY is unset', () => {
    const { seen, invoke } = wrap(undefined);
    const error = invoke(metadataWith({ 'module-name': 'other' })) as any;
    assert.equal(error?.code, status.PERMISSION_DENIED);
    assert.match(error.message, /GRPC_KEY/);
    assert.equal(seen.called, false);
  });

  it('sets module-name from a verified grpc-token', () => {
    const { seen, invoke } = wrap(KEY);
    const token = createSigner({ key: KEY, expiresIn: 60_000 })({
      moduleName: 'database',
    });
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

  it('rejects an expired grpc-token', () => {
    const { seen, invoke } = wrap(KEY);
    const iat = Math.floor(Date.now() / 1000) - 600;
    const token = createSigner({ key: KEY, expiresIn: 60_000 })({
      moduleName: 'database',
      iat,
    });
    const error = invoke(metadataWith({ 'grpc-token': token }));
    assert.equal(error?.code, status.PERMISSION_DENIED);
    assert.equal(seen.called, false);
  });

  it('accepts a grpc-token without an expiry by default', () => {
    const { seen, invoke } = wrap(KEY);
    const token = createSigner({ key: KEY })({ moduleName: 'database' });
    assert.equal(invoke(metadataWith({ 'grpc-token': token })), null);
    assert.deepEqual(seen.moduleName, ['database']);
  });

  it('rejects a grpc-token without an expiry when expiry is required', () => {
    process.env.GRPC_REQUIRE_TOKEN_EXPIRY = 'true';
    try {
      const { seen, invoke } = wrap(KEY);
      const token = createSigner({ key: KEY })({ moduleName: 'database' });
      const error = invoke(metadataWith({ 'grpc-token': token }));
      assert.equal(error?.code, status.PERMISSION_DENIED);
      assert.equal(seen.called, false);
    } finally {
      delete process.env.GRPC_REQUIRE_TOKEN_EXPIRY;
    }
  });

  it('warns once per caller module for tokens without an expiry', () => {
    const messages: string[] = [];
    const original = console.warn;
    console.warn = (m: string) => messages.push(String(m));
    try {
      const { invoke } = wrap(KEY);
      const token = createSigner({ key: KEY })({ moduleName: 'warned-module' });
      invoke(metadataWith({ 'grpc-token': token }));
      invoke(metadataWith({ 'grpc-token': token }));
      assert.equal(messages.filter(m => m.includes('warned-module')).length, 1);
    } finally {
      console.warn = original;
    }
  });
});

describe('wrapGrpcFunctions call gate', () => {
  function gated(reason: () => string | undefined) {
    let calls = 0;
    const wrapped = wrapGrpcFunctions(
      {
        unary: (_call: unknown, callback: (e: unknown, r?: unknown) => void) => {
          calls++;
          callback(null, {});
        },
        stream: () => {
          calls++;
        },
      },
      () => {},
      true,
      reason,
    );
    return { wrapped, calls: () => calls };
  }

  it('answers unary calls with UNAVAILABLE and skips the handler while gated', () => {
    const { wrapped, calls } = gated(() => 'starting');
    let error: any;
    wrapped.unary({ metadata: new Metadata() }, (e: unknown) => (error = e));
    assert.equal(error.code, status.UNAVAILABLE);
    assert.match(error.message, /starting/);
    assert.equal(calls(), 0);
  });

  it('answers streaming calls (no callback) with UNAVAILABLE on the stream', () => {
    const { wrapped, calls } = gated(() => 'shutting down');
    const emitted: any[] = [];
    wrapped.stream({
      metadata: new Metadata(),
      emit: (_event: string, err: unknown) => emitted.push(err),
    });
    assert.equal(emitted[0].code, status.UNAVAILABLE);
    assert.equal(calls(), 0);
  });

  it('lets calls through once the gate opens', () => {
    let reason: string | undefined = 'starting';
    const { wrapped, calls } = gated(() => reason);
    reason = undefined;
    let error: unknown = 'unset';
    wrapped.unary({ metadata: new Metadata() }, (e: unknown) => (error = e));
    assert.equal(error, null);
    assert.equal(calls(), 1);
  });
});

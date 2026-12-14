const UNAVAILABLE = 14;

export type GrpcHandler = (call: any, callback?: any) => unknown;

/**
 * gRPC handlers that answer UNAVAILABLE (retried by the SDK) until `resolve` returns
 * the real handlers. Unary handlers get (call, callback), streaming ones only (call).
 * The real handlers are resolved once: they are cached after the first call that has them.
 */
export function createGatedHandlers(
  names: readonly string[],
  resolve: () => Record<string, GrpcHandler> | undefined,
  message = 'Core is starting',
) {
  let real: Record<string, GrpcHandler> | undefined;
  const gated: Record<string, GrpcHandler> = {};
  for (const name of names) {
    gated[name] = (call, callback) => {
      real ??= resolve();
      const handler = real?.[name];
      if (handler) return handler(call, callback);
      if (typeof callback === 'function') {
        callback({ code: UNAVAILABLE, details: message, message });
      } else {
        call.emit('error', { code: UNAVAILABLE, details: message, message });
      }
    };
  }
  return gated;
}

/**
 * The gated list and the real handlers must name the same RPCs: a handler missing from
 * the list would be unreachable, a name without a handler would answer UNAVAILABLE forever.
 * @throws on drift
 */
export function assertSameRpcNames(
  names: readonly string[],
  handlers: Record<string, unknown>,
) {
  const real = Object.keys(handlers);
  const missing = names.filter(name => typeof handlers[name] !== 'function');
  const extra = real.filter(name => !names.includes(name));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `Config RPC list out of sync with the handlers (no handler for: ${
        missing.join(', ') || '-'
      }; not gated: ${extra.join(', ') || '-'})`,
    );
  }
}

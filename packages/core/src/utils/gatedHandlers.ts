const UNAVAILABLE = 14;

export type GrpcHandler = (call: any, callback?: any) => unknown;

/**
 * gRPC handlers that answer UNAVAILABLE (retried by the SDK) until `resolve` returns
 * the real handlers. Unary handlers get (call, callback), streaming ones only (call).
 */
export function createGatedHandlers(
  names: readonly string[],
  resolve: () => Record<string, GrpcHandler> | undefined,
  message = 'Core is starting',
) {
  const gated: Record<string, GrpcHandler> = {};
  for (const name of names) {
    gated[name] = (call, callback) => {
      const handlers = resolve();
      const handler = handlers?.[name];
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

import { createVerifier } from 'fast-jwt';
import { status } from '@grpc/grpc-js';
import { ConduitGrpcSdk, GrpcCallback } from '@conduitplatform/grpc-sdk';
import { hasDebugInfo, toGrpcStatus } from './toGrpcStatus.js';

interface JWT {
  moduleName: string;
  iat: number;
  exp?: number;
}

const warnedNonExpiringCallers = new Set<string>();

export function wrapGrpcFunctions(
  functions: { [name: string]: Function },
  postponeRestart: () => void,
  noAuth: boolean = false,
  /** Returns a reason when calls must be refused with UNAVAILABLE (starting up, shutting down). */
  rejectCall?: () => string | undefined,
) {
  const grpcKey = process.env.GRPC_KEY;
  const verify =
    grpcKey && !noAuth
      ? createVerifier({ key: grpcKey, clockTolerance: 30_000, cache: true })
      : undefined;
  const wrappedFunctions: { [name: string]: Function } = {};
  Object.keys(functions).forEach(name => {
    wrappedFunctions[name] = (call: any, callback: any) => {
      // UNAVAILABLE is retried by clients (UNIMPLEMENTED and handler errors are not), so a
      // replica that is not ready yet, or is going away, gets the call sent elsewhere.
      // Streaming handlers get no callback and take the same path through call.emit('error').
      const rejection = rejectCall?.();
      if (rejection) {
        return throwError(callback, rejection, status.UNAVAILABLE, call);
      }
      ConduitGrpcSdk.Metrics?.increment('internal_grpc_requests_total');
      postponeRestart();
      // module-name is only trusted when derived from a verified grpc-token.
      call.metadata.remove('module-name');
      if (!grpcKey && !noAuth) {
        return throwError(
          callback,
          'GRPC_KEY is not configured',
          status.PERMISSION_DENIED,
          call,
        );
      }
      if (verify) {
        const grpcToken = call.metadata.get('grpc-token')[0];
        if (!grpcToken) {
          return throwError(
            callback,
            'No gRPC protection token provided',
            status.PERMISSION_DENIED,
            call,
          );
        }
        try {
          const jwt: JWT = verify(grpcToken);
          if (jwt.exp === undefined) {
            if (process.env.GRPC_REQUIRE_TOKEN_EXPIRY === 'true') {
              throw new Error('gRPC protection token has no expiry');
            }
            if (!warnedNonExpiringCallers.has(jwt.moduleName)) {
              warnedNonExpiringCallers.add(jwt.moduleName);
              ConduitGrpcSdk.Logger.warn(
                `Module '${jwt.moduleName}' sent a gRPC token without an expiry. Upgrade it, then set GRPC_REQUIRE_TOKEN_EXPIRY=true to reject such tokens`,
              );
            }
          }
          call.metadata.set('module-name', jwt.moduleName);
        } catch {
          return throwError(
            callback,
            'Failed to verify gRPC protection token. GRPC_KEY value differs',
            status.PERMISSION_DENIED,
            call,
          );
        }
      }
      let invoked: any | Promise<any>;
      try {
        invoked = functions[name](call, callback);
      } catch (error) {
        const { code, message, log } = toGrpcStatus(error);
        if (hasDebugInfo(error)) ConduitGrpcSdk.Logger.error(log);
        return throwError(callback, message, code, call);
      }
      if (typeof invoked?.then === 'function') {
        invoked.then().catch((error: Error) => {
          const { code, message, log } = toGrpcStatus(error);
          if (hasDebugInfo(error)) ConduitGrpcSdk.Logger.error(log);
          return throwError(callback, message, code, call);
        });
      }
    };
  });
  return wrappedFunctions;
}

function throwError(
  callback: GrpcCallback<any> | undefined,
  message: string,
  code: status = status.INTERNAL,
  call?: { emit?: (event: 'error', error: object) => unknown },
) {
  if (callback) {
    callback({ code, message });
    return;
  }
  // Streaming handlers get no callback: the status travels as an error on the stream.
  call?.emit?.('error', { code, message, details: message });
}

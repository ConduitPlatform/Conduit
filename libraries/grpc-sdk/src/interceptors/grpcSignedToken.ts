import { CallOptions, ClientMiddlewareCall, Metadata } from 'nice-grpc';
import { refreshGrpcToken } from '../utilities/grpcToken.js';

export function getGrpcSignedTokenInterceptor(grpcToken: string) {
  return async function* middleware<Request, Response>(
    call: ClientMiddlewareCall<Request, Response>,
    options: CallOptions,
  ) {
    if (!options.metadata) {
      options.metadata = Metadata();
    }
    options.metadata?.set('grpc-token', refreshGrpcToken(grpcToken) ?? grpcToken);
    return yield* call.next(call.request, options);
  };
}

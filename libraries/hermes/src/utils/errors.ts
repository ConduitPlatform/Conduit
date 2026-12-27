import { status } from '@grpc/grpc-js';

/** Text of a failed connection: a system error code, an IP address or a stream reset. */
const CONNECTION_FAILURE =
  /\bE(CONN|HOST|NET|ADDR|TIMEDOUT|PIPE|NOTFOUND|AI_)|\bRST_STREAM\b|\b\d{1,3}(\.\d{1,3}){3}\b/;

/**
 * The text of a gRPC error for a client. gRPC writes the address of the module into the
 * errors it raises itself when a module is down or slow: clients get a neutral text for
 * those, and the caller has to log the error.
 */
export function clientMessage(err: { code: number; details: string }): string {
  if (err.code === status.UNAVAILABLE) return 'Service temporarily unavailable';
  if (err.code === status.DEADLINE_EXCEEDED) return 'The request took too long';
  const internal = err.code === status.INTERNAL || err.code === status.UNKNOWN;
  return internal && CONNECTION_FAILURE.test(err.details)
    ? 'Something went wrong'
    : err.details;
}

/** An error as sockets may pass it on to a client. */
export function clientError(err: any) {
  if (typeof err?.code !== 'number' || typeof err.details !== 'string') return err;
  const details = clientMessage(err);
  if (details === err.details) return err;
  return Object.assign(new Error(details), { code: err.code, details });
}

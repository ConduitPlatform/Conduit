type Subscribable = {
  status: string;
  subscribe: (...args: any[]) => any;
  once(event: 'ready', listener: () => void): unknown;
};

/**
 * ioredis writes SUBSCRIBE while a (re)connecting client is still in its handshake. The
 * ready check (INFO) then fails with "Connection in subscriber mode", reconnecting in a
 * loop and rejecting queued commands. Holding SUBSCRIBE back until `ready` avoids that
 * and keeps the ready check (commands wait while Redis is LOADING; Sentinel role check).
 */
export function deferSubscribeUntilReady<T extends Subscribable>(
  client: T,
  onError?: (err: Error) => void,
): T {
  const subscribe = client.subscribe.bind(client);
  // one 'ready' listener however many subscribes queue up
  let pending: (() => void)[] | null = null;
  const call = (args: any[]) => {
    const result = subscribe(...args);
    // the adapter does not await it; a rejection would be unhandled
    Promise.resolve(result).catch(err => onError?.(err as Error));
    return result;
  };
  client.subscribe = (...args: any[]) => {
    if (client.status === 'ready' && !pending) return call(args);
    return new Promise(resolve => {
      if (!pending) {
        pending = [];
        client.once('ready', () => {
          const queued = pending!;
          pending = null;
          queued.forEach(run => run());
        });
      }
      pending.push(() => resolve(call(args)));
    });
  };
  return client;
}

/** Applies deferSubscribeUntilReady to every duplicate of `client`, not to `client` itself. */
export function deferDuplicatesSubscribe<
  T extends { duplicate: (...args: any[]) => Subscribable },
>(client: T, onError?: (err: Error) => void): T {
  const duplicate = client.duplicate.bind(client);
  client.duplicate = (...args: any[]) =>
    deferSubscribeUntilReady(duplicate(...args), onError);
  return client;
}

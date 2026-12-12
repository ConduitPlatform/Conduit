/**
 * Long-lived server streams (module list watchers, health watchers) never end by
 * themselves, so gRPC's tryShutdown would wait for them until its budget is spent and
 * then be forced. They are tracked here and ended, normally, once tryShutdown has been
 * started (GOAWAY sent, listener closed): clients see a regular end of stream and
 * reconnect elsewhere, and tryShutdown completes as soon as the unary calls are done.
 * No runtime imports, so that its tests can load it through node's type stripping.
 */
export interface EndableCall {
  end(): void;
}

export interface OpenStreams<T extends EndableCall> {
  /** False when the streams were already ended: the call is ended at once and not kept. */
  add(call: T): boolean;
  /** Stream cleanup (cancelled/close/error). Idempotent. */
  remove(call: T): void;
  /** Writers check this before writing: an ended or finished call is not open. */
  isOpen(call: T): boolean;
  /** Ends every open call normally. Idempotent; later `add`s are ended on arrival. */
  endAll(): void;
}

export function createOpenStreams<T extends EndableCall>(): OpenStreams<T> {
  const open = new Set<T>();
  let ended = false;
  const endOne = (call: T) => {
    try {
      call.end();
    } catch {
      // already finished or torn down: nothing left to end
    }
  };
  return {
    add(call) {
      if (ended) {
        endOne(call);
        return false;
      }
      open.add(call);
      return true;
    },
    remove(call) {
      open.delete(call);
    },
    isOpen: call => open.has(call),
    endAll() {
      ended = true;
      const calls = [...open];
      open.clear();
      for (const call of calls) endOne(call);
    },
  };
}

/**
 * Starts the graceful server shutdown, and only then ends the streams: ending them first
 * would let their clients reconnect to this server before it stopped accepting.
 * The returned promise is the shutdown's; streams are ended even if starting it throws.
 */
export function tryShutdownThenEndStreams(
  tryShutdown: () => Promise<void>,
  endStreams: () => void,
): Promise<void> {
  let attempt: Promise<void>;
  try {
    attempt = tryShutdown();
  } catch (err) {
    attempt = Promise.reject(err);
  }
  endStreams();
  return attempt;
}

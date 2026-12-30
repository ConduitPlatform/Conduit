import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';

export const LIMIT_MS = 2000;

/** A call that Redis has not answered in time, until it does. */
let unanswered: Promise<unknown> | undefined;

/**
 * Waits for a call to Redis, but not for long. While Redis is away its client keeps every
 * call, and makes them afterwards: one that was given up here can still take effect. Until
 * the first of them is answered the others do not wait, as removing many relations makes
 * two calls for each.
 */
export async function inTime<T>(call: Promise<T>, limit = LIMIT_MS): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    const giveUp = () => {
      if (!unanswered) {
        const answered = () => (unanswered = undefined);
        unanswered = call.then(answered, answered);
      }
      reject(new ModuleError(errors.REDIS_TIMEOUT));
    };
    timer = setTimeout(giveUp, unanswered ? 0 : limit);
  });
  try {
    return await Promise.race([call, late]);
  } finally {
    clearTimeout(timer);
  }
}

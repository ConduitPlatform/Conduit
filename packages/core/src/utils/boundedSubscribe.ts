import { withTimeout } from './withTimeout.js';

/**
 * Waits for an acknowledged bus subscription, but never longer than `timeoutMs`: a slow
 * SUBSCRIBE must not hold up what comes next (the registry recovery), which re-reads
 * the persisted state anyway. A failed or late subscription is reported, not thrown.
 * @returns whether the subscription was acknowledged in time
 */
export async function subscribeBounded(options: {
  subscribe: () => Promise<void>;
  timeoutMs: number;
  onFailure: (error: unknown) => void;
}): Promise<boolean> {
  try {
    await withTimeout('bus subscribe', options.subscribe, options.timeoutMs);
    return true;
  } catch (error) {
    options.onFailure(error);
    return false;
  }
}

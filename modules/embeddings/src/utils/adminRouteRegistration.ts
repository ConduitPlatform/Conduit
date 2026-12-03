/**
 * Publishes admin routes with the module's own URL and retries transient
 * registration failures. Callers must invoke this only after registerModule,
 * and must await the returned promise: a floating rejection crashes the process.
 */

const DEFAULT_ATTEMPTS = 5;
const DEFAULT_INITIAL_DELAY_MS = 250;
const MAX_DELAY_MS = 4_000;

export type AdminRouteRegistrationOptions = {
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  initialDelayMs?: number;
};

/** Same address ManagedModule registers: SERVICE_URL, then the v0.15 SERVICE_IP alias. */
export function moduleServiceUrl(
  env: { SERVICE_URL?: string; SERVICE_IP?: string },
  registeredAddress = '',
): string {
  return env.SERVICE_URL || env.SERVICE_IP || registeredAddress;
}

export async function registerRoutesWithBackoff(options: {
  serviceUrl: string;
  register: (serviceUrl: string) => Promise<unknown>;
  logError: (message: string, error: unknown) => void;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  initialDelayMs?: number;
}): Promise<void> {
  const sleep =
    options.sleep ??
    (ms =>
      new Promise<void>(resolve => {
        setTimeout(resolve, ms);
      }));
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_ATTEMPTS);
  let delay = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await options.register(options.serviceUrl);
      return;
    } catch (error) {
      const retry = attempt < maxAttempts;
      options.logError(
        retry
          ? `Failed to register admin routes (attempt ${attempt} of ${maxAttempts})`
          : `Failed to register admin routes after ${maxAttempts} attempts`,
        error,
      );
      if (!retry) return;
      await sleep(delay);
      delay = Math.min(delay * 2, MAX_DELAY_MS);
    }
  }
}

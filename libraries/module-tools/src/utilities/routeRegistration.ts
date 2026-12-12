/**
 * Registers a module's routes with core (admin) or the router (client) until it works.
 * Both calls are idempotent on the receiving side, and the target may well be restarting,
 * so a failure is an outage to wait out, not a reason to die or to stay unregistered.
 * Self-contained on purpose (tested without the rest of the package).
 */

export type RouteRegistrationOutcome = 'registered' | 'stopped' | 'refused';

export interface RouteRegistrationDeps {
  register: () => Promise<unknown>;
  sleep: (ms: number) => Promise<void>;
  /** shutdown began, or a newer registration of the same routes took over */
  shouldStop: () => boolean;
  /** retrying cannot fix it (bad token, invalid request) */
  isPermanent: (err: unknown) => boolean;
  retryDelayMs: (failedAttempts: number, err: unknown) => number;
  /** the first failure of an outage; later failures are silent */
  onOutage: (err: unknown) => void;
  /** success after at least one failure */
  onRecovered: (failedAttempts: number) => void;
  /**
   * A long outage is not silent forever: every `reminderEveryMs` of failing (default 5
   * minutes) this reports how often it failed and the last error.
   */
  onStillFailing?: (failedAttempts: number, lastErr: unknown) => void;
  reminderEveryMs?: number;
  now?: () => number;
  onRefused: (err: unknown) => void;
}

/**
 * `first` settles after the first attempt (true when it succeeded) and never rejects, so
 * a caller that awaits it is not held up by an outage; `done` settles when the loop ends.
 * Neither ever rejects: an unhandled rejection is what killed modules while core restarted.
 */
export function startRouteRegistration(deps: RouteRegistrationDeps): {
  first: Promise<boolean>;
  done: Promise<RouteRegistrationOutcome>;
} {
  let settleFirst: (registered: boolean) => void = () => {};
  const first = new Promise<boolean>(resolve => {
    settleFirst = resolve;
  });
  const done = (async (): Promise<RouteRegistrationOutcome> => {
    let failures = 0;
    let lastReminder = 0;
    const now = deps.now ?? Date.now;
    const reminderEveryMs = deps.reminderEveryMs ?? 300_000;
    try {
      for (;;) {
        if (deps.shouldStop()) return 'stopped';
        try {
          await deps.register();
          settleFirst(true);
          if (failures > 0) deps.onRecovered(failures);
          return 'registered';
        } catch (err) {
          settleFirst(false);
          if (deps.isPermanent(err)) {
            deps.onRefused(err);
            return 'refused';
          }
          if (failures === 0) {
            deps.onOutage(err);
            lastReminder = now();
          } else if (deps.onStillFailing && now() - lastReminder >= reminderEveryMs) {
            lastReminder = now();
            deps.onStillFailing(failures, err);
          }
          failures++;
          await deps.sleep(deps.retryDelayMs(failures - 1, err));
        }
      }
    } finally {
      settleFirst(false);
    }
  })();
  return { first, done };
}

/**
 * What a module registered, per kind ('admin' routes go to core, 'client' routes to the
 * router), so that it can be announced again when the receiver lost it. A later
 * registration of the same owner, or one that shares a route name with an earlier owner
 * of the same kind, replaces the earlier entry: modules build a new routing manager on
 * every config update, and only the newest set may be replayed.
 */
export class RouteLedger<T> {
  private entries: { owner: T; kind: string; names: Set<string> }[] = [];

  record(owner: T, kind: string, names: string[]) {
    this.entries = this.entries.filter(
      e => e.owner !== owner && !(e.kind === kind && names.some(n => e.names.has(n))),
    );
    this.entries.push({ owner, kind, names: new Set(names) });
  }

  /** Whether `owner` is still the latest registration for the routes it announced. */
  includes(owner: T): boolean {
    return this.entries.some(e => e.owner === owner);
  }

  /** In the order they were last registered. */
  owners(kind?: string): T[] {
    return this.entries
      .filter(e => kind === undefined || e.kind === kind)
      .map(e => e.owner);
  }

  clear() {
    this.entries = [];
  }
}

import {
  applyCheckResult,
  applyConfirmedDown,
  CONFIRMATION_DEADLINE_MS,
  CONFIRMATION_DELAY_MS,
  checkDeadlineMs,
  confirmNotServing,
  decideReport,
  type MonitorConfig,
  recheckDelayMs,
  shouldPrune,
  type Transition,
} from './moduleHealthState.js';

export type TrackedModule = {
  address: string;
  serving: boolean;
  /** When the module was last observed serving (or registered). */
  lastSeenServing?: number;
};

export interface ModuleHealthTrackerDeps {
  config: MonitorConfig;
  modules: {
    get(name: string): TrackedModule | undefined;
    set(name: string, module: TrackedModule): void;
    delete(name: string): void;
    names(): string[];
  };
  /** Creates or moves the module's client to `address`; never closes it otherwise. */
  connect(name: string, address: string): void;
  /** One health check against `address`. true only for SERVING; may reject. */
  check(name: string, address: string, deadlineMs: number): Promise<boolean>;
  /** Called with the module's serving flag after every applied result. */
  publishServing(
    name: string,
    address: string,
    serving: boolean,
    transition: Transition,
  ): void;
  onPrune(name: string, address: string, notServingForMs: number): void;
  onError(message: string, error: unknown): void;
  now(): number;
  sleep(ms: number): Promise<void>;
}

type Tracking = {
  failures: number;
  nextCheckAt: number;
  /** Bumped by events that make an in-flight check or confirmation stale. */
  epoch: number;
};

/**
 * Serving state of the registered modules: hysteresis for periodic checks, the
 * report/confirmation contract for registrations and probes, backoff for modules
 * that are down, and pruning. The registry and every side effect are injected.
 */
export class ModuleHealthTracker {
  private readonly tracking = new Map<string, Tracking>();
  /** Modules with a confirmation in flight; true when another was requested meanwhile. */
  private readonly confirming = new Map<string, boolean>();
  /** Modules that got a registration or probe since the last takeRecentReports(). */
  private recentReports = new Set<string>();

  private readonly deps: ModuleHealthTrackerDeps;

  constructor(deps: ModuleHealthTrackerDeps) {
    this.deps = deps;
  }

  /** Checks all due modules in parallel, then prunes. Never rejects on a module's account. */
  async tick() {
    const now = this.deps.now();
    const due = this.deps.modules
      .names()
      .filter(name => !this.confirming.has(name) && this.track(name).nextCheckAt <= now);
    await Promise.allSettled(due.map(name => this.checkAndApply(name)));
    this.prune();
  }

  /**
   * A registration or a health probe reported by (or on behalf of) a module.
   * SERVING raises the module at once. A non-SERVING report never lowers a serving
   * module by itself: it triggers a confirmation through core's own client.
   */
  report(
    kind: 'register' | 'probe',
    name: string,
    address: string,
    reportedServing: boolean,
  ) {
    const now = this.deps.now();
    this.recentReports.add(name);
    const previous = this.deps.modules.get(name);
    const decision = decideReport(previous?.serving, reportedServing);
    const tracking = this.track(name);
    if (kind === 'register' || decision === 'raise') tracking.failures = 0;
    if (kind === 'register' || decision === 'raise' || previous?.address !== address) {
      tracking.epoch++;
    }
    // the module is reachable: check it on the next tick instead of after its backoff
    tracking.nextCheckAt = 0;

    const lastSeenServing =
      kind === 'register' || decision === 'raise'
        ? now
        : (previous?.lastSeenServing ?? now);
    this.deps.modules.set(name, {
      address,
      serving: decision !== 'record-not-serving',
      lastSeenServing,
    });
    this.connectSafely(name, address);

    if (decision === 'raise') {
      this.deps.publishServing(name, address, true, previous?.serving ? null : 'up');
    } else if (decision === 'record-not-serving') {
      this.deps.publishServing(name, address, false, null);
    } else if (!this.deps.config.disableRemoval) {
      this.startConfirmation(name);
    }
  }

  /**
   * Records a module learned from a second-hand source (persisted state, a bus message
   * without a status) as not serving, and checks it on the next tick: nothing else is
   * known about it, so it is never assumed to serve. Does nothing for a known module.
   * @returns whether the module was added
   */
  adopt(name: string, address: string) {
    if (this.deps.modules.get(name)) return false;
    const tracking = this.track(name);
    tracking.failures = 0;
    tracking.nextCheckAt = 0;
    tracking.epoch++;
    this.deps.modules.set(name, {
      address,
      serving: false,
      lastSeenServing: this.deps.now(),
    });
    this.connectSafely(name, address);
    return true;
  }

  /**
   * Persisted state names another address for a module that nothing fresher
   * contradicts: follow it. The serving flag stays until the next checks decide.
   */
  moveTo(name: string, address: string) {
    const entry = this.deps.modules.get(name);
    if (!entry || entry.address === address) return;
    const tracking = this.track(name);
    tracking.epoch++;
    tracking.nextCheckAt = 0;
    this.deps.modules.set(name, { ...entry, address });
    this.connectSafely(name, address);
  }

  /** Checks one module now (outside the tick), e.g. during startup recovery. */
  checkNow(name: string) {
    return this.checkAndApply(name);
  }

  /** Names reported (registered or probed) since the last call. */
  takeRecentReports() {
    const taken = this.recentReports;
    this.recentReports = new Set();
    return taken;
  }

  private connectSafely(name: string, address: string) {
    try {
      this.deps.connect(name, address);
    } catch (error) {
      this.deps.onError(`failed to open client for ${name} ${address}`, error);
    }
  }

  private track(name: string) {
    let tracking = this.tracking.get(name);
    if (!tracking) {
      tracking = { failures: 0, nextCheckAt: 0, epoch: 0 };
      this.tracking.set(name, tracking);
    }
    return tracking;
  }

  private async checkAndApply(name: string) {
    const entry = this.deps.modules.get(name);
    if (!entry) return;
    const { address } = entry;
    const epoch = this.track(name).epoch;
    let serving = false;
    try {
      serving = await this.deps.check(
        name,
        address,
        checkDeadlineMs(this.deps.config.intervalMs),
      );
    } catch {
      // a failed check is a non-serving result
    }
    this.apply(name, address, epoch, state =>
      applyCheckResult(state, serving, this.deps.config.failureThreshold),
    );
  }

  /** Applies a result unless the module was re-registered, moved or removed meanwhile. */
  private apply(
    name: string,
    address: string,
    epoch: number,
    transform: (state: { serving: boolean; failures: number }) => {
      next: { serving: boolean; failures: number };
      transition: Transition;
    },
  ) {
    const entry = this.deps.modules.get(name);
    const tracking = this.track(name);
    if (!entry || entry.address !== address || tracking.epoch !== epoch) return;
    const now = this.deps.now();
    const { next, transition } = transform({
      serving: entry.serving,
      failures: tracking.failures,
    });
    tracking.failures = next.failures;
    tracking.nextCheckAt = now + recheckDelayMs(next.failures, this.deps.config);
    this.deps.modules.set(name, {
      address,
      serving: next.serving,
      lastSeenServing: next.serving ? now : (entry.lastSeenServing ?? now),
    });
    this.deps.publishServing(name, address, next.serving, transition);
  }

  private startConfirmation(name: string) {
    if (this.confirming.has(name)) {
      // single-flight; the one in flight may have been made stale by this report
      this.confirming.set(name, true);
      return;
    }
    this.confirming.set(name, false);
    this.confirm(name)
      .catch(error => this.deps.onError(`confirmation failed for ${name}`, error))
      .finally(() => {
        const again = this.confirming.get(name);
        this.confirming.delete(name);
        if (again && this.deps.modules.get(name)?.serving) this.startConfirmation(name);
      });
  }

  private async confirm(name: string) {
    const start = this.deps.modules.get(name);
    if (!start) return;
    const epoch = this.track(name).epoch;
    const { failureThreshold } = this.deps.config;
    let gone = false;
    let lastAddress = start.address;
    const allDown = await confirmNotServing({
      attempts: failureThreshold,
      delayMs: CONFIRMATION_DELAY_MS,
      sleep: this.deps.sleep,
      check: async () => {
        // the CURRENT address: the module may have moved since the report
        const entry = this.deps.modules.get(name);
        if (!entry || this.track(name).epoch !== epoch) {
          gone = true;
          return true;
        }
        lastAddress = entry.address;
        return this.deps.check(name, entry.address, CONFIRMATION_DEADLINE_MS);
      },
    });
    if (gone) return;
    this.apply(name, lastAddress, epoch, state =>
      allDown
        ? applyConfirmedDown(state, failureThreshold)
        : applyCheckResult(state, true, failureThreshold),
    );
  }

  private prune() {
    const { config } = this.deps;
    if (config.pruneAfterMs <= 0 || config.disableRemoval) return;
    const now = this.deps.now();
    for (const name of this.deps.modules.names()) {
      const entry = this.deps.modules.get(name);
      if (!entry) continue;
      if (entry.lastSeenServing === undefined) {
        // e.g. written by a bus message: start counting now rather than pruning at once
        this.deps.modules.set(name, { ...entry, lastSeenServing: now });
        continue;
      }
      if (
        shouldPrune({
          serving: entry.serving,
          lastSeenServing: entry.lastSeenServing,
          now,
          pruneAfterMs: config.pruneAfterMs,
        })
      ) {
        this.deps.modules.delete(name);
        this.tracking.delete(name);
        this.deps.onPrune(name, entry.address, now - entry.lastSeenServing);
      }
    }
  }
}

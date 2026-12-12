import {
  applyCheckResult,
  CHECK_GUARD_MARGIN_MS,
  type CheckOutcome,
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
import { withTimeout } from './withTimeout.js';

export type TrackedModule = {
  address: string;
  serving: boolean;
  /**
   * When the module last answered a health check (SERVING or not), registered or
   * reported. Only silence for SERVICE_PRUNE_AFTER_MS gets a module pruned: a module
   * that answers NOT_SERVING is alive and must stay reachable.
   */
  lastSeenAlive?: number;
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
  /** One health check against `address`; a rejection counts as no answer. */
  check(name: string, address: string, deadlineMs: number): Promise<CheckOutcome>;
  /**
   * Bounds a check that ignores its own deadline, so that it cannot stall the tick.
   * Defaults to withTimeout; injectable because tests have no real timers.
   */
  withDeadline?<T>(what: string, op: () => Promise<T>, ms: number): Promise<T>;
  /** Called with the module's serving flag after every applied result. */
  publishServing(
    name: string,
    address: string,
    serving: boolean,
    transition: Transition,
  ): void;
  onPrune(name: string, address: string, silentForMs: number): void;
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
  /** Module -> sequence number of its latest registration or probe. */
  private readonly recentReports = new Map<string, number>();
  private reportSeq = 0;
  private stopped = false;

  private readonly deps: ModuleHealthTrackerDeps;

  constructor(deps: ModuleHealthTrackerDeps) {
    this.deps = deps;
  }

  /**
   * Shutdown has begun: no check result is applied from now on, so nothing lowers or
   * raises a module, prunes, or writes state. Registrations and probes are still
   * recorded (they are explicit requests, and a lost one would not be repaired by a
   * process that is going away), but they start no confirmation.
   */
  stop() {
    this.stopped = true;
  }

  /** Checks all due modules in parallel, then prunes. Never rejects on a module's account. */
  async tick() {
    if (this.stopped) return;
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
   * Only a registration may move a known module to another address: a probe carries
   * whatever address its sender believes in and says nothing about where to reach it.
   */
  report(
    kind: 'register' | 'probe',
    name: string,
    reportedAddress: string,
    reportedServing: boolean,
  ) {
    const now = this.deps.now();
    // a probe does not move the address, so it must not make this core's address win
    // the state sync
    if (kind === 'register') this.recentReports.set(name, ++this.reportSeq);
    const previous = this.deps.modules.get(name);
    const address = kind === 'probe' && previous ? previous.address : reportedAddress;
    const decision = decideReport(previous?.serving, reportedServing);
    const tracking = this.track(name);
    // only raising a module is evidence of health: a non-serving registration must not
    // erase the failures (and backoff) of a module that is being counted down
    if (decision === 'raise') tracking.failures = 0;
    if (kind === 'register' || decision === 'raise' || previous?.address !== address) {
      tracking.epoch++;
    }
    // the module is reachable: check it on the next tick instead of after its backoff
    tracking.nextCheckAt = 0;

    this.deps.modules.set(name, {
      address,
      serving: decision !== 'record-not-serving',
      lastSeenAlive: now,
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
      lastSeenAlive: this.deps.now(),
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

  /**
   * Snapshot of the modules registered since they were last
   * forgotten. Nothing is consumed: a sync that fails half-way keeps them for the next.
   */
  recentReportsSnapshot(): ReadonlyMap<string, number> {
    return new Map(this.recentReports);
  }

  /** Forgets the snapshot's reports, except for modules reported again since. */
  forgetRecentReports(snapshot: ReadonlyMap<string, number>) {
    for (const [name, seq] of snapshot) {
      if (this.recentReports.get(name) === seq) this.recentReports.delete(name);
    }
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

  /** One check that can neither throw nor outlive its deadline by more than the margin. */
  private async runCheck(
    name: string,
    address: string,
    deadlineMs: number,
  ): Promise<CheckOutcome> {
    const guard = this.deps.withDeadline ?? withTimeout;
    try {
      return await guard(
        `health check of ${name}`,
        () => this.deps.check(name, address, deadlineMs),
        deadlineMs + CHECK_GUARD_MARGIN_MS,
      );
    } catch {
      return 'no-answer';
    }
  }

  /**
   * A tick's check. A result other than SERVING is not a failure by itself: with
   * several replicas behind one address, round-robin may land on a starting or
   * inactive one while the others serve. It is followed by a burst of quick checks
   * (stopping at the first SERVING), and the tick counts as ONE failure only if the
   * whole burst fails. The burst's checks share the client's round-robin position
   * with all other traffic, so they are not independent: K such failed ticks in a
   * row (the hysteresis) are required before a serving module is lowered.
   * Time per module and tick is bounded: the check's deadline plus K quick checks and
   * the pauses between them, all inside the tick, so the next tick never overlaps.
   */
  private async checkAndApply(name: string) {
    if (this.stopped) return;
    const entry = this.deps.modules.get(name);
    if (!entry) return;
    const { address } = entry;
    const epoch = this.track(name).epoch;
    const { failureThreshold, intervalMs } = this.deps.config;
    const first = await this.runCheck(name, address, checkDeadlineMs(intervalMs));
    let serving = first === 'serving';
    let answered = first !== 'no-answer';
    if (!serving && entry.serving) {
      const burst = await confirmNotServing({
        attempts: failureThreshold,
        delayMs: CONFIRMATION_DELAY_MS,
        sleep: this.deps.sleep,
        check: async () => {
          const current = this.deps.modules.get(name);
          if (
            !current ||
            current.address !== address ||
            this.track(name).epoch !== epoch
          ) {
            return 'serving'; // stale: stop; apply() drops the result
          }
          return this.runCheck(name, address, CONFIRMATION_DEADLINE_MS);
        },
      });
      serving = !burst.allDown;
      answered ||= burst.answered;
    }
    this.apply(
      name,
      address,
      epoch,
      state => applyCheckResult(state, serving, failureThreshold),
      answered,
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
    answered: boolean,
  ) {
    // also covers a check that was already in flight when shutdown began
    if (this.stopped) return;
    const entry = this.deps.modules.get(name);
    const tracking = this.track(name);
    if (!entry || entry.address !== address || tracking.epoch !== epoch) return;
    const now = this.deps.now();
    let { next, transition } = transform({
      serving: entry.serving,
      failures: tracking.failures,
    });
    if (this.deps.config.disableRemoval && entry.serving && !next.serving) {
      // debugging switch: modules are never lowered, the checks still run
      next = { serving: true, failures: next.failures };
      transition = null;
    }
    tracking.failures = next.failures;
    // a module that answers is alive: look at it again on the next tick (we want to
    // see it turn SERVING quickly); only silence is backed off
    tracking.nextCheckAt = answered
      ? now
      : now + recheckDelayMs(next.failures, this.deps.config);
    this.deps.modules.set(name, {
      address,
      serving: next.serving,
      lastSeenAlive: answered ? now : (entry.lastSeenAlive ?? now),
    });
    this.deps.publishServing(name, address, next.serving, transition);
  }

  private startConfirmation(name: string) {
    if (this.stopped) return;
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
    const burst = await confirmNotServing({
      attempts: failureThreshold,
      delayMs: CONFIRMATION_DELAY_MS,
      sleep: this.deps.sleep,
      check: async () => {
        // the CURRENT address: the module may have moved since the report
        const entry = this.deps.modules.get(name);
        if (!entry || this.track(name).epoch !== epoch) {
          gone = true;
          return 'serving';
        }
        lastAddress = entry.address;
        return this.runCheck(name, entry.address, CONFIRMATION_DEADLINE_MS);
      },
    });
    if (gone) return;
    this.apply(
      name,
      lastAddress,
      epoch,
      // a failed burst is one failure, like a failed tick: its checks share the
      // round-robin position with other traffic, so with several replicas it can
      // fail while the others serve. The following ticks decide.
      state => applyCheckResult(state, !burst.allDown, failureThreshold),
      burst.answered,
    );
  }

  private prune() {
    if (this.stopped) return;
    const { config } = this.deps;
    if (config.pruneAfterMs <= 0 || config.disableRemoval) return;
    const now = this.deps.now();
    for (const name of this.deps.modules.names()) {
      const entry = this.deps.modules.get(name);
      if (!entry) continue;
      if (entry.lastSeenAlive === undefined) {
        // e.g. written by a bus message: start counting now rather than pruning at once
        this.deps.modules.set(name, { ...entry, lastSeenAlive: now });
        continue;
      }
      if (
        shouldPrune({
          serving: entry.serving,
          lastSeenAlive: entry.lastSeenAlive,
          now,
          pruneAfterMs: config.pruneAfterMs,
        })
      ) {
        this.deps.modules.delete(name);
        this.tracking.delete(name);
        this.recentReports.delete(name);
        this.deps.onPrune(name, entry.address, now - entry.lastSeenAlive);
      }
    }
  }
}

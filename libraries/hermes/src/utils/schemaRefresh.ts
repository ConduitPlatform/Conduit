/**
 * Reports a false -> true move of a peer's serving state. The SDK repeats "serving"
 * events (level-triggered), and the state seen first is not an edge: it is what the
 * initial load already covered.
 */
export function createRiseDetector(): (serving: boolean) => boolean {
  let sawDown = false;
  return serving => {
    if (!serving) {
      sawDown = true;
      return false;
    }
    const rose = sawDown;
    sawDown = false;
    return rose;
  };
}

export const DEFAULT_SCHEMA_REFRESH_INTERVAL_MS = 10 * 60 * 1000;

/**
 * The anti-entropy interval from `SCHEMA_TYPES_REFRESH_INTERVAL_MS`: unset or not a
 * number gives the default, 0 (or less) disables the periodic refresh.
 */
export function parseRefreshIntervalMs(
  raw: string | undefined,
  defaultMs = DEFAULT_SCHEMA_REFRESH_INTERVAL_MS,
): number {
  if (raw === undefined || raw.trim() === '') return defaultMs;
  const value = Number(raw);
  if (!Number.isFinite(value)) return defaultMs;
  return value > 0 ? Math.floor(value) : 0;
}

/**
 * Calls `onTick` every `intervalMs` without keeping the process alive; an interval of 0
 * starts nothing. Returns the function that stops it.
 */
export function startPeriodicTrigger(
  intervalMs: number,
  onTick: () => void,
  setIntervalFn: (fn: () => void, ms: number) => { unref?: () => unknown } = setInterval,
  clearIntervalFn: (timer: any) => void = clearInterval,
): () => void {
  if (!(intervalMs > 0)) return () => {};
  const timer = setIntervalFn(onTick, intervalMs);
  timer.unref?.();
  return () => clearIntervalFn(timer);
}

export interface SchemaRefresherDeps {
  /** fetches and applies the schema types; throws when the database cannot be reached */
  refresh: () => Promise<void>;
  onError: (error: unknown, attempt: number, final: boolean) => void;
  debounceMs: number;
  retryDelaysMs: number[];
  setTimer?: (fn: () => void, ms: number) => () => void;
}

const defaultSetTimer = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

/**
 * Runs `refresh` once the triggers have been quiet for `debounceMs` (a restarting
 * database may come up, drop and come up again), retrying a failed run a few times.
 * A trigger during a run schedules one more run afterwards, since the run may have
 * read the old state. Never rejects.
 */
export class SchemaRefresher {
  private readonly setTimer: (fn: () => void, ms: number) => () => void;
  private cancelTimer?: () => void;
  private running = false;
  private again = false;
  private disposed = false;

  constructor(private readonly deps: SchemaRefresherDeps) {
    this.setTimer = deps.setTimer ?? defaultSetTimer;
  }

  trigger() {
    if (this.disposed) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.cancelTimer?.();
    this.cancelTimer = this.setTimer(() => {
      this.cancelTimer = undefined;
      void this.run();
    }, this.deps.debounceMs);
  }

  dispose() {
    this.disposed = true;
    this.cancelTimer?.();
    this.cancelTimer = undefined;
  }

  private async run() {
    this.running = true;
    try {
      for (let attempt = 0; attempt <= this.deps.retryDelaysMs.length; attempt++) {
        if (this.disposed) return;
        try {
          await this.deps.refresh();
          return;
        } catch (error) {
          const final = attempt === this.deps.retryDelaysMs.length;
          this.deps.onError(error, attempt + 1, final);
          if (final) return;
          await new Promise<void>(resolve => {
            this.setTimer(resolve, this.deps.retryDelaysMs[attempt]);
          });
        }
      }
    } finally {
      this.running = false;
      if (this.again) {
        this.again = false;
        this.trigger();
      }
    }
  }
}

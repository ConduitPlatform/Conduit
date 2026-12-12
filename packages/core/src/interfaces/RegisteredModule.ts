export interface RegisteredModule {
  address: string;
  serving: boolean;
  /** When the module was last observed serving (or registered); drives pruning. */
  lastSeenServing?: number;
}

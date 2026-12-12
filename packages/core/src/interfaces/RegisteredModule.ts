export interface RegisteredModule {
  address: string;
  serving: boolean;
  /** When the module last answered a health check, registered or reported; drives pruning. */
  lastSeenAlive?: number;
}

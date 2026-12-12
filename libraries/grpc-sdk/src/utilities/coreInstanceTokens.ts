/**
 * Remembers which core processes (by the random id each one returns from
 * `RegisterModule`) this module has already announced itself to. A core we have seen
 * before kept what we announced, or repairs it itself; a new one, or one that does not
 * send an id (older cores), may have an empty registry and needs the announcements again.
 * The set is bounded: a module outliving many rollouts forgets the oldest ids, which
 * only costs one extra replay if such a core ever answers again.
 */
export class CoreInstanceTokens {
  private readonly seen: string[] = [];

  constructor(private readonly max = 16) {}

  /** The startup registration: the module is about to announce everything anyway. */
  record(token: string | undefined | null): void {
    if (!token) return;
    this.touch(token);
  }

  /**
   * @param quietRecycle the connection to core came back right after the module-list
   *   stream ended in an expected recycle (server max connection age). Only an older
   *   core, one that sends no id, is judged by that: it cannot tell us whether it is the
   *   same process, and replaying after every recycle (minutes apart, all replicas)
   *   would be a constant load. With an id the id alone decides.
   * @returns whether the module has to announce its config schema and routes again
   */
  replayNeeded(token: string | undefined | null, quietRecycle = false): boolean {
    if (!token) return !quietRecycle;
    const known = this.seen.includes(token);
    this.touch(token);
    return !known;
  }

  private touch(token: string) {
    const at = this.seen.indexOf(token);
    if (at !== -1) this.seen.splice(at, 1);
    this.seen.push(token);
    while (this.seen.length > this.max) this.seen.shift();
  }
}

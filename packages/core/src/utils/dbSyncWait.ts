/**
 * Whether a config read waits for the first database -> Redis sync. The database module
 * registers as not serving, migrates, and only then turns serving, so "registered" (core
 * is the authority on that) is the right condition, not "serving". With no database
 * module at all (core alone in local dev) there is nothing to wait for.
 */
export function shouldWaitForDbSync(state: { databaseRegistered: boolean }) {
  return state.databaseRegistered;
}

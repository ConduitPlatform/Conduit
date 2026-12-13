import { migratingComms } from '../permissions/index.js';

/**
 * Whether a schema registered by `ownerModule` may be stored over the `_DeclaredSchema`
 * row that exists for its name (`undefined`/`null`: there is none, anyone may create it).
 * Shared by the ownership check before a registration and by the re-check after a lost
 * create race, where the row is a peer's.
 */
export function mayStoreOverDeclaredSchema(
  existing: { ownerModule?: string; parentSchema?: unknown } | null | undefined,
  ownerModule: string | undefined,
): boolean {
  if (!existing) return true;
  if (existing.parentSchema) return false;
  if (existing.ownerModule === ownerModule) return true;
  // Legacy (<= 0.16) email/sms/push-notifications schema being claimed by
  // communications. The coms migration normally reassigns these on database
  // startup, but it is skipped on replicas (e.g. during rolling upgrades), so
  // allow the takeover here; storing the schema updates its ownerModule.
  return migratingComms(existing.ownerModule, ownerModule);
}

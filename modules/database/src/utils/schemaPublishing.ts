/** Whether a locally created schema is announced to the other database instances. */
export function shouldPublishSchema(o: {
  instanceSync: boolean;
  publish?: boolean;
}): boolean {
  return !o.instanceSync && o.publish !== false;
}

/**
 * Whether a schema received over the bus (`database:create:schema`) may be applied.
 * System schemas are never taken from a peer: each instance owns its own definition,
 * and older images still publish them.
 */
export function shouldApplyIncomingSchema(
  name: string,
  systemSchemaNames: ReadonlySet<string>,
): boolean {
  return !systemSchemaNames.has(name);
}

/**
 * Bus messages from different replicas are not ordered against each other, or against
 * the database writes they announce. A create/delete message that lost the race is
 * recognisable by the shared truth, the `_DeclaredSchema` row: a create is stale when
 * the row is gone again (deleted since), a delete is stale when the row exists again
 * (re-created since). `declared` is undefined when it could not be looked up, then
 * the message is applied as before.
 */
export function isStaleSchemaSync(
  event: 'create' | 'delete',
  declared: boolean | undefined,
): boolean {
  if (declared === undefined) return false;
  return event === 'create' ? !declared : declared;
}

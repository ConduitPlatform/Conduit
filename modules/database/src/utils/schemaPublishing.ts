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

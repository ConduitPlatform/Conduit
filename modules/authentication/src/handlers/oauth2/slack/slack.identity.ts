export interface SlackUserStore {
  findMany(query: Record<string, unknown>): Promise<Array<Record<string, any>>>;
  updateMany(
    query: Record<string, unknown>,
    update: Record<string, unknown>,
  ): Promise<unknown>;
}

// accounts linked before the user id was available hold the profile's avatar hash as id;
// the hash is not unique, so only a single match in the current workspace is migrated
export async function migrateLegacySlackId(
  store: SlackUserStore,
  ids: { userId: string; legacyId?: string; teamId?: string },
): Promise<void> {
  const { userId, legacyId, teamId } = ids;
  if (!legacyId || legacyId === userId) return;
  const current = await store.findMany({ 'slack.id': userId });
  if (current.length > 0) return;
  const legacy = await store.findMany({ 'slack.id': legacyId });
  if (legacy.length !== 1) return;
  const storedTeam = legacy[0].slack?.data?.team;
  if (teamId && typeof storedTeam === 'string' && storedTeam !== teamId) return;
  await store.updateMany({ _id: legacy[0]._id }, { 'slack.id': userId });
}

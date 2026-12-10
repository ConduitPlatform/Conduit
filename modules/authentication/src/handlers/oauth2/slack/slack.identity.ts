/** The user lookups the Slack id migration needs. */
export interface SlackUserStore {
  findMany(query: Record<string, unknown>): Promise<Array<Record<string, any>>>;
  updateMany(
    query: Record<string, unknown>,
    update: Record<string, unknown>,
  ): Promise<unknown>;
}

/**
 * Accounts linked before the Slack user id was available hold the profile's avatar hash
 * as their provider id. When no account holds the user id yet, the account with the
 * avatar hash as its id is moved over to the user id. The avatar hash is not unique (users
 * with the same avatar share it), so the account is taken only when it is the single match
 * and, where the stored profile names a workspace, that workspace is the current one.
 */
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

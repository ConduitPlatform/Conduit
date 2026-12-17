/**
 * IO side of the realm GitOps export/import. The transforms live in
 * ./realmExport.logic.ts.
 */
import { ConduitGrpcSdk, Indexable, parseErrorPayload } from '@conduitplatform/grpc-sdk';
import { ModuleError } from '@conduitplatform/module-tools';
import { isOauthServerSlugLocked, oauthServerDisabledBy } from './oauthServer.logic.js';
import { revokeRealmGrants } from './oauthGrants.js';
import { errors } from '../errors.js';
import { OAuthConnection, RealmSettings, Team } from '../models/index.js';
import { assertTeamPromotable } from '../admin/realm.logic.js';
import { promoteTeamToRealm } from '../admin/realm.js';
import {
  assertNoNestedRealm,
  assertSlugAvailable,
  assertSlugUniqueAfterWrite,
  invalidateRealmCache,
  normalizeIdList,
  realmsEnabled,
  toFullLeafStrategies,
} from './realm.js';
import {
  applyTrustedHomeRealms,
  buildImportedSettings,
  buildSlugById,
  decideTrustedHomeRealms,
  exportRealmSettings,
  exportTeamRealm,
  ImportedRealm,
  importedConnectionSlugs,
  ImportTally,
  parseImportedRealm,
  realmsDisabledSkipMessage,
  resolveImportedConnections,
  topLevelTeamQuery,
  TrustedHomeRealmsDecision,
} from './realmExport.logic.js';

/**
 * `realm` (and, for realm teams, `realmSettings`) of every team, keyed by team id.
 * Secrets are not selected from the database and are exported as null regardless.
 */
export async function buildTeamRealmExports(
  teams: Indexable[],
): Promise<Map<string, Indexable>> {
  const exports = new Map<string, Indexable>();
  const realmTeamIds = teams
    .filter(team => team.realm?.enabled === true)
    .map(team => String(team._id));
  const settings = realmTeamIds.length
    ? await RealmSettings.getInstance().findMany({ team: { $in: realmTeamIds } })
    : [];
  const settingsByTeam = new Map(settings.map(item => [String(item.team), item]));
  const slugById = buildSlugById(teams);
  const connectionSlugById = new Map(
    (await OAuthConnection.getInstance().findMany({}, { select: '_id slug' })).map(
      connection => [String(connection._id), connection.slug],
    ),
  );
  for (const team of teams) {
    const id = String(team._id);
    const entry: Indexable = { realm: exportTeamRealm(team) };
    const stored = settingsByTeam.get(id);
    if (team.realm?.enabled === true && stored) {
      entry.realmSettings = exportRealmSettings(stored, slugById, connectionSlugById);
    }
    exports.set(id, entry);
  }
  return exports;
}

type EnabledRealm = Extract<ImportedRealm, { enabled: true }>;

type PreparedRealm = {
  index: number;
  name: string;
  team: Team;
  parsed: EnabledRealm;
};

/**
 * Slug -> realm team id for every trusted home realm the file names, resolved before
 * anything is written: the realms of the file itself win (their teams become realms
 * under that slug), the rest comes from the realms in the database. A slug that is in
 * neither is simply absent: the caller fails closed (see decideTrustedHomeRealms).
 */
async function resolveTrustedSlugs(
  prepared: PreparedRealm[],
): Promise<Map<string, string>> {
  const idBySlug = new Map<string, string>();
  for (const item of prepared) {
    if (!idBySlug.has(item.parsed.slug)) {
      idBySlug.set(item.parsed.slug, String(item.team._id));
    }
  }
  const wanted = new Set<string>();
  for (const item of prepared) {
    for (const slug of item.parsed.allowedHomeRealmSlugs ?? []) {
      if (!idBySlug.has(slug)) wanted.add(slug);
    }
  }
  if (wanted.size > 0) {
    const query: Indexable = {
      'realm.slug': { $in: Array.from(wanted) },
      'realm.enabled': true,
    };
    const realmTeams = await Team.getInstance().findMany(query, {
      readPreference: 'primary',
    });
    for (const realmTeam of realmTeams) {
      const slug = realmTeam.realm?.slug;
      if (slug && !idBySlug.has(slug)) idBySlug.set(slug, String(realmTeam._id));
    }
  }
  return idBySlug;
}

/** Overwrites the settings of a team that is already a realm (the file wins). */
async function updateExistingRealm(
  grpcSdk: ConduitGrpcSdk,
  team: Team,
  slug: string,
  stored: Indexable | null,
  write: { settings: Indexable; oauthSecrets: Indexable },
): Promise<void> {
  const teamId = String(team._id);
  await assertNoNestedRealm(teamId, undefined, { promote: true });
  if (isOauthServerSlugLocked(stored?.oauthServer) && team.realm?.slug !== slug) {
    throw new ModuleError(errors.REALM_SLUG_LOCKED);
  }
  await assertSlugAvailable(slug, teamId);

  const previousRealm = team.realm;
  const previousSettings = stored
    ? {
        active: stored.active,
        strategies: stored.strategies,
        registration: stored.registration,
        policies: stored.policies,
        oauthServer: stored.oauthServer,
        oauthSecrets: stored.oauthSecrets ?? {},
      }
    : null;
  // slug: null releases the slug on SQL, where a leaf that is not written is kept
  const previousRealmWrite = {
    enabled: previousRealm?.enabled === true,
    slug: previousRealm?.enabled === true ? (previousRealm.slug ?? null) : null,
  };
  const restore = async () => {
    // best effort, never masks the error that triggered it
    await Team.getInstance()
      .findByIdAndUpdate(teamId, { realm: previousRealmWrite } as Indexable)
      .catch(err => ConduitGrpcSdk.Logger.error(err as Error));
    if (stored && previousSettings) {
      await RealmSettings.getInstance()
        .findByIdAndUpdate(stored._id, previousSettings as Indexable)
        .catch(err => ConduitGrpcSdk.Logger.error(err as Error));
    } else {
      await RealmSettings.getInstance()
        .deleteMany({ team: teamId })
        .catch(err => ConduitGrpcSdk.Logger.error(err as Error));
    }
  };

  try {
    await grpcSdk.database!.withOptionalTransaction(async db => {
      if (stored) {
        // the file is the source of truth: every leaf is written (see
        // toFullLeafStrategies), an unset credential as an explicit null, so SQL drops
        // the stored value as well
        await RealmSettings.getInstance().findByIdAndUpdate(
          stored._id,
          {
            ...write.settings,
            strategies: toFullLeafStrategies(write.settings.strategies),
            oauthSecrets: write.oauthSecrets,
          } as Indexable,
          { transaction: db },
        );
      } else {
        await RealmSettings.getInstance().create(
          {
            team: teamId,
            ...write.settings,
            oauthSecrets: write.oauthSecrets,
          } as Indexable,
          { transaction: db },
        );
      }
      await Team.getInstance().findByIdAndUpdate(
        teamId,
        { realm: { enabled: true, slug } },
        { transaction: db },
      );
    });
    // after the commit: a concurrent writer of the same slug must be visible to the check
    await assertSlugUniqueAfterWrite(slug, teamId);
  } catch (e) {
    await restore();
    throw e;
  }
  if (oauthServerDisabledBy(stored?.oauthServer, write.settings.oauthServer)) {
    await revokeRealmGrants(teamId);
  }
}

/**
 * The team a record that asks for a realm is applied to, or null when the record is not
 * a realm (or the realms feature is off: reported on `tally` as skipped).
 */
async function prepareImportedRealm(
  rec: Indexable,
  index: number,
  name: string,
  tally: ImportTally,
): Promise<PreparedRealm | null> {
  const parsed = parseImportedRealm(rec);
  if (!parsed.enabled) return null;
  if (!realmsEnabled()) {
    // flag off = no realm data is written, same as the admin routes
    tally.skipped(realmsDisabledSkipMessage(name));
    return null;
  }
  const team = await Team.getInstance().findOne(topLevelTeamQuery(name), {
    readPreference: 'primary',
  });
  if (!team) {
    throw new ModuleError({
      ...errors.TEAM_NOT_FOUND,
      message: 'no top-level team with this name (realms are top-level)',
    });
  }
  return { index, name, team, parsed };
}

async function prepareImportedRealms(
  records: Indexable[],
  tally: ImportTally,
): Promise<PreparedRealm[]> {
  const prepared: PreparedRealm[] = [];
  for (let index = 0; index < records.length; index++) {
    const rec = records[index];
    const name = rec.name as string;
    if (!name) continue;
    try {
      const item = await prepareImportedRealm(rec, index, name, tally);
      if (item) prepared.push(item);
    } catch (e) {
      tally.failed(index, `${name}: realm: ${parseErrorPayload(e).message}`);
    }
  }
  return prepared;
}

/**
 * Writes one prepared realm: overwrites an existing realm or promotes the team. Returns
 * the trusted home realms decision it was written with.
 */
async function writeImportedRealm(
  grpcSdk: ConduitGrpcSdk,
  { team, parsed }: PreparedRealm,
  idBySlug: ReadonlyMap<string, string>,
): Promise<TrustedHomeRealmsDecision | null> {
  const teamId = String(team._id);
  const isRealm = team.realm?.enabled === true;
  const stored = isRealm
    ? await RealmSettings.getInstance().findOne(
        { team: teamId },
        { select: '+oauthSecrets', readPreference: 'primary' },
      )
    : null;
  const decision = decideTrustedHomeRealms({
    slugs: parsed.allowedHomeRealmSlugs,
    unresolved: parsed.unresolvedHomeRealms,
    idBySlug,
    storedIds: stored
      ? normalizeIdList(stored.policies?.guests?.allowedHomeRealms)
      : null,
  });
  const slugs = importedConnectionSlugs(parsed.input);
  const connections = slugs.length
    ? await OAuthConnection.getInstance().findMany(
        { slug: { $in: slugs } },
        { select: '_id slug' },
      )
    : [];
  const built = buildImportedSettings({
    input: resolveImportedConnections(
      parsed.input,
      new Map(connections.map(connection => [connection.slug, String(connection._id)])),
    ),
    existingSecrets: stored?.oauthSecrets,
    existingOAuthServer: stored?.oauthServer,
    oauthServerContext: {
      slug: parsed.slug,
      hostUrl: (await grpcSdk.config.get('router'))?.hostUrl,
    },
  });
  const settings = applyTrustedHomeRealms(built.settings, decision);

  if (isRealm) {
    await updateExistingRealm(grpcSdk, team, parsed.slug, stored, {
      settings,
      oauthSecrets: built.oauthSecrets,
    });
  } else {
    assertTeamPromotable(team);
    await promoteTeamToRealm(
      grpcSdk,
      team,
      { slug: parsed.slug, settings, oauthSecrets: built.oauthSecrets },
      { notify: false },
    );
  }
  return decision;
}

function missingTrustedRealmsMessage(
  name: string,
  decision: TrustedHomeRealmsDecision,
): string {
  return (
    `${name}: realm: trusted home realms not found: ${decision.missing.join(', ')}` +
    (decision.disallowGuests
      ? ' (guests are disabled until they are set)'
      : ' (kept the stored list)')
  );
}

/**
 * Applies the `realm` / `realmSettings` of exported team records on teams that already
 * exist (by name, with their parents set). Realms are top-level, so the team is looked up
 * by name on the top level. Never imports secrets (the ones stored are kept).
 *  - a team that is not a realm yet goes through `promoteTeamToRealm`, like the admin
 *    route: its existing members become home users / guests, a guest the realm refuses
 *    fails the team (nothing written for it);
 *  - a realm that exists is overwritten with the file's settings;
 *  - realms that are in the database but not (enabled) in the file are left alone
 *    (demotion is destructive);
 *  - trusted home realm slugs are resolved before the first write and fail closed: an
 *    unresolved entry keeps the stored list of an existing realm, or disables guests of a
 *    new one, and the team is reported as failed.
 * While the realms feature is off nothing is written: every record that asks for a realm
 * is reported on `tally` as skipped (`REALMS_DISABLED`), like the admin routes.
 * Every problem is recorded on `tally` per record. Returns whether any realm was written.
 */
export async function importTeamRealms(
  grpcSdk: ConduitGrpcSdk,
  records: Indexable[],
  tally: ImportTally,
): Promise<boolean> {
  const prepared = await prepareImportedRealms(records, tally);
  if (prepared.length === 0) return false;

  let idBySlug: Map<string, string>;
  try {
    idBySlug = await resolveTrustedSlugs(prepared);
  } catch (e) {
    // nothing was written: fail every realm rather than guessing the trusted realms
    for (const item of prepared) {
      tally.failed(item.index, `${item.name}: realm: ${parseErrorPayload(e).message}`);
    }
    return false;
  }

  let changed = false;
  for (const item of prepared) {
    try {
      const decision = await writeImportedRealm(grpcSdk, item, idBySlug);
      changed = true;
      if (decision && decision.missing.length > 0) {
        tally.failed(item.index, missingTrustedRealmsMessage(item.name, decision));
      }
    } catch (e) {
      tally.failed(item.index, `${item.name}: realm: ${parseErrorPayload(e).message}`);
    }
  }
  if (changed) invalidateRealmCache();
  return changed;
}

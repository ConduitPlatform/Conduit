import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteReturnDefinition,
  Indexable,
  ParsedRouterRequest,
  TYPE,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import {
  ConduitBoolean,
  ConduitJson,
  ConduitNumber,
  ConduitObjectId,
  ConduitString,
  ModuleError,
  RoutingManager,
} from '@conduitplatform/module-tools';
import escapeStringRegexp from 'escape-string-regexp';
import { isNil } from 'lodash-es';
import { REALM_UPDATE_EVENT } from '../constants/index.js';
import {
  assertConnectionsExist,
  connectionIdsOf,
} from '../handlers/connections/connectionStore.js';
import { errors } from '../errors.js';
import {
  OAuthClient,
  RealmMembership,
  RealmSettings,
  Team,
  User,
} from '../models/index.js';
import { deleteSessionTokens } from '../utils/sessionRevocation.js';
import { revokeRealmGrants } from '../utils/oauthGrants.js';
import {
  isReservedOidcSlug,
  issuerHostUrlError,
  oauthServerSettingsOf,
  realmIssuer,
} from '../utils/oauthServer.logic.js';
import {
  assertNoNestedRealm,
  assertRealmPrincipalsFree,
  assertSlugAvailable,
  assertSlugUniqueAfterWrite,
  assertValidSlug,
  defaultRealmSettings,
  deleteUserTeamRelations,
  endRealmSessions,
  evaluateGuestAllowed,
  grantRealmMembership,
  invalidateRealmCache,
  RealmOAuthSecrets,
  realmsEnabled,
  revokeRealmMembership,
} from '../utils/realm.js';
import {
  assertRealmTeamIds,
  collectTeamSubtreeIds,
  collectTeamUserIds,
  requireAuthorization,
  revokeRealmlessTokens,
} from '../utils/teamRealm.js';
import {
  assertTeamPromotable,
  buildRealmSettingsWrite,
  DEMOTE_STEPS,
  DemoteStep,
  guestsNotAllowedError,
  planOldHomeMembership,
  planPromoteMembers,
  PromotePlan,
  RealmSettingsFields,
  resolveSlugChange,
  toRealmDto,
  toRealmMember,
} from './realm.logic.js';

const BATCH_SIZE = 100;

function chunk<T>(items: T[], size: number = BATCH_SIZE): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return batches;
}

const realmErrors = {
  notFound: errors.REALM_NOT_FOUND,
  disabled: errors.REALMS_DISABLED,
};

async function findUsersByIds(ids: string[]): Promise<User[]> {
  const users: User[] = [];
  for (const batch of chunk(ids)) {
    users.push(...(await User.getInstance().findMany({ _id: { $in: batch } })));
  }
  return users;
}

/** Every replica clears its realm cache and refreshes routes on this event. */
function notifyRealmChange(
  grpcSdk: ConduitGrpcSdk,
  teamId: string,
  onRealmChange?: () => void,
) {
  invalidateRealmCache();
  grpcSdk.bus?.publish(REALM_UPDATE_EVENT, JSON.stringify({ teamId }));
  onRealmChange?.();
}

/** Home users get the realm as home realm (if they had none) and a home membership. */
async function convertMembers(
  grpcSdk: ConduitGrpcSdk,
  teamId: string,
  plan: PromotePlan,
) {
  for (const batch of chunk(plan.setHomeRealm)) {
    await User.getInstance().updateMany({ _id: { $in: batch } }, { homeRealm: teamId });
    // their global sessions end with the move into the realm
    await revokeRealmlessTokens(batch);
  }
  // the authorization relations already exist, only the memberships are written
  for (const batch of chunk(plan.home, 25)) {
    await Promise.all(
      batch.map(userId =>
        grantRealmMembership(grpcSdk, {
          userId,
          realmTeamId: teamId,
          type: 'home',
        }),
      ),
    );
  }
  for (const batch of chunk(plan.guests, 25)) {
    await Promise.all(
      batch.map(userId =>
        grantRealmMembership(grpcSdk, {
          userId,
          realmTeamId: teamId,
          type: 'guest',
          // already judged by planPromoteMembers
          enforceGuestPolicy: false,
        }),
      ),
    );
  }
}

/** Best effort: never masks the error that triggered it. */
async function rollbackPromote(teamId: string, plan: PromotePlan) {
  const steps: (() => Promise<unknown>)[] = [
    () => RealmMembership.getInstance().deleteMany({ realm: teamId }),
    async () => {
      for (const batch of chunk(plan.setHomeRealm)) {
        await User.getInstance().updateMany(
          { _id: { $in: batch }, homeRealm: teamId },
          { homeRealm: null },
        );
      }
    },
    // the slug is released with an explicit null (SQL keeps a leaf that is not written)
    () =>
      Team.getInstance().findByIdAndUpdate(teamId, {
        realm: { enabled: false, slug: null },
      } as Indexable),
    () => RealmSettings.getInstance().deleteMany({ team: teamId }),
  ];
  for (const step of steps) {
    try {
      await step();
    } catch (e) {
      ConduitGrpcSdk.Logger.error(e as Error);
    }
  }
}

/**
 * Turns a team into a realm, converting its existing members: the single code path of
 * the promote route and of the GitOps import, so both keep the same invariants.
 *  - members without a home realm become home users (the realm becomes their home);
 *  - members homed in another realm become guests, subject to `settings.policies.guests`;
 *    when the realm refuses any of them GUESTS_NOT_ALLOWED is thrown BEFORE anything is
 *    written, listing the users;
 *  - the write is rolled back (best effort) when a later step fails.
 * The caller validates the request (promotable team, slug, settings, trusted home realm
 * ids) and builds `settings`. Throws REALM_NESTED / REALM_SLUG_TAKEN. `notify: false`
 * leaves the cache invalidation, the bus event and the route refresh to the caller (a
 * batch import does it once at the end); the local cache is cleared on failure either way.
 * Returns the promoted team.
 */
export async function promoteTeamToRealm(
  grpcSdk: ConduitGrpcSdk,
  team: Pick<Team, '_id'>,
  input: {
    slug: string;
    settings: RealmSettingsFields;
    oauthSecrets: RealmOAuthSecrets;
  },
  options: { onRealmChange?: () => void; notify?: boolean } = {},
): Promise<Team> {
  const teamId = String(team._id);
  const { slug, settings, oauthSecrets } = input;
  await assertNoNestedRealm(teamId, undefined, { promote: true });
  await assertSlugAvailable(slug, teamId);

  // decide what happens to the existing members before writing anything
  const teamIds = await collectTeamSubtreeIds(teamId);
  const memberIds = await collectTeamUserIds(grpcSdk, teamIds);
  const members = await findUsersByIds(memberIds);
  const plan = planPromoteMembers(members, teamId, settings.policies);
  if (plan.rejected.length > 0) throw guestsNotAllowedError(plan.rejected, 'promote');
  // every member joins the realm (home or guest): one principal per identifier, judged
  // among the members and against the realm, before anything is written
  const joining = new Set([...plan.home, ...plan.guests]);
  await assertRealmPrincipalsFree(
    teamId,
    members.filter(member => joining.has(String(member._id))),
  );

  // leftovers of an earlier, half-demoted realm would trip the unique team index
  await RealmSettings.getInstance().deleteMany({ team: teamId });
  const notify = () => {
    if (options.notify === false) invalidateRealmCache();
    else notifyRealmChange(grpcSdk, teamId, options.onRealmChange);
  };
  try {
    await RealmSettings.getInstance().create({
      team: teamId,
      ...settings,
      oauthSecrets,
    } as Indexable);
    await Team.getInstance().findByIdAndUpdate(teamId, {
      realm: { enabled: true, slug },
    });
    await assertSlugUniqueAfterWrite(slug, teamId);
    await convertMembers(grpcSdk, teamId, plan);
  } catch (e) {
    await rollbackPromote(teamId, plan);
    notify();
    throw e;
  }
  notify();
  return (await Team.getInstance().findOne({ _id: teamId }))!;
}

export class RealmsAdmin {
  constructor(
    private readonly grpcSdk: ConduitGrpcSdk,
    /** runs on this replica after a realm write (the bus skips the publisher) */
    private readonly onRealmChange?: () => void,
    private readonly oidc: {
      ensureOidcSigningKeys?: () => Promise<void>;
      getHostUrl?: () => Promise<string | undefined>;
    } = {},
  ) {}

  declareRoutes(routingManager: RoutingManager) {
    routingManager.route(
      {
        path: '/realms',
        action: ConduitRouteActions.GET,
        queryParams: {
          skip: ConduitNumber.Optional,
          limit: ConduitNumber.Optional,
          sort: ConduitString.Optional,
          search: ConduitString.Optional,
        },
        name: 'GetRealms',
        description: 'Lists realm teams with their settings (secrets masked) and counts.',
      },
      new ConduitRouteReturnDefinition('GetRealms', {
        realms: { type: [TYPE.JSON], required: true },
        count: ConduitNumber.Required,
      }),
      this.getRealms.bind(this),
    );
    routingManager.route(
      {
        path: '/realms/:teamId',
        action: ConduitRouteActions.GET,
        urlParams: { teamId: ConduitObjectId.Required },
        errors: [errors.REALM_NOT_FOUND],
        name: 'GetRealm',
        description: 'Gets a realm: its team, settings (secrets masked) and counts.',
      },
      new ConduitRouteReturnDefinition('Realm', {
        team: ConduitJson.Required,
        settings: ConduitJson.Required,
        counts: { home: ConduitNumber.Required, guest: ConduitNumber.Required },
      }),
      this.getRealm.bind(this),
    );
    routingManager.route(
      {
        path: '/teams/:teamId/realm',
        action: ConduitRouteActions.POST,
        urlParams: { teamId: ConduitObjectId.Required },
        bodyParams: {
          slug: ConduitString.Required,
          active: ConduitBoolean.Optional,
          strategies: ConduitJson.Optional,
          policies: ConduitJson.Optional,
          registration: ConduitJson.Optional,
          linking: ConduitJson.Optional,
          oauthServer: ConduitJson.Optional,
        },
        errors: [
          errors.REALMS_DISABLED,
          errors.TEAM_NOT_FOUND,
          errors.TEAM_ALREADY_REALM,
          errors.DEFAULT_TEAM_REALM_CONFLICT,
          errors.REALM_SLUG_INVALID,
          errors.REALM_SETTINGS_INVALID,
          errors.OAUTH_ISSUER_HOST_INVALID,
          errors.REALM_NESTED,
          errors.REALM_SLUG_TAKEN,
          errors.GUESTS_NOT_ALLOWED,
          errors.LINK_CONFLICT,
          errors.AUTHORIZATION_UNAVAILABLE,
        ],
        name: 'PromoteTeamToRealm',
        description:
          'Turns a top-level team into a realm. Existing members become home users, ' +
          'or guests when they already belong to another realm.',
      },
      new ConduitRouteReturnDefinition('PromoteTeamToRealm', {
        team: ConduitJson.Required,
        settings: ConduitJson.Required,
        counts: { home: ConduitNumber.Required, guest: ConduitNumber.Required },
      }),
      this.promote.bind(this),
    );
    routingManager.route(
      {
        path: '/teams/:teamId/realm',
        action: ConduitRouteActions.PATCH,
        urlParams: { teamId: ConduitObjectId.Required },
        bodyParams: {
          slug: ConduitString.Optional,
          force: ConduitBoolean.Optional,
          active: ConduitBoolean.Optional,
          strategies: ConduitJson.Optional,
          policies: ConduitJson.Optional,
          registration: ConduitJson.Optional,
          linking: ConduitJson.Optional,
          oauthServer: ConduitJson.Optional,
        },
        errors: [
          errors.REALMS_DISABLED,
          errors.REALM_NOT_FOUND,
          errors.REALM_SLUG_CHANGE_REQUIRES_FORCE,
          errors.REALM_SLUG_LOCKED,
          errors.REALM_SLUG_INVALID,
          errors.REALM_SETTINGS_INVALID,
          errors.OAUTH_ISSUER_HOST_INVALID,
          errors.REALM_SLUG_TAKEN,
        ],
        name: 'UpdateRealm',
        description:
          'Updates realm settings (deep merge, arrays replace). A credential sent as ' +
          'null is cleared so the provider inherits the global configuration again. ' +
          'Changing the slug needs force.',
      },
      new ConduitRouteReturnDefinition('UpdateRealm', {
        team: ConduitJson.Required,
        settings: ConduitJson.Required,
        counts: { home: ConduitNumber.Required, guest: ConduitNumber.Required },
      }),
      this.updateRealm.bind(this),
    );
    routingManager.route(
      {
        path: '/realms/:teamId/oauth-server/reset-issuer',
        action: ConduitRouteActions.POST,
        urlParams: { teamId: ConduitObjectId.Required },
        errors: [
          errors.REALMS_DISABLED,
          errors.REALM_NOT_FOUND,
          errors.OAUTH_SERVER_NOT_ENABLED,
          errors.OAUTH_ISSUER_HOST_INVALID,
          errors.REALM_SLUG_INVALID,
        ],
        name: 'ResetRealmOAuthServerIssuer',
        description:
          'Recomputes the realm OIDC issuer from the current router hostUrl and slug and revokes all grants of the realm. Use it after fixing a wrong hostUrl.',
      },
      new ConduitRouteReturnDefinition('ResetRealmOAuthServerIssuer', {
        issuer: ConduitString.Required,
        previousIssuer: ConduitString.Required,
        revokedGrants: ConduitNumber.Required,
      }),
      this.resetOAuthIssuer.bind(this),
    );
    routingManager.route(
      {
        path: '/teams/:teamId/realm',
        action: ConduitRouteActions.DELETE,
        urlParams: { teamId: ConduitObjectId.Required },
        queryParams: { force: ConduitBoolean.Optional },
        errors: [errors.REALM_NOT_FOUND, errors.REALM_HAS_HOME_USERS],
        name: 'DemoteRealm',
        description:
          'Turns a realm back into a plain team. Refused while home users exist, ' +
          'unless forced, which blocks them and ends their sessions.',
      },
      new ConduitRouteReturnDefinition('DemoteRealm', {
        message: ConduitString.Required,
        blockedUsers: ConduitNumber.Required,
      }),
      this.demoteRealm.bind(this),
    );
    routingManager.route(
      {
        path: '/realms/:teamId/members',
        action: ConduitRouteActions.GET,
        urlParams: { teamId: ConduitObjectId.Required },
        queryParams: {
          type: ConduitString.Optional,
          skip: ConduitNumber.Optional,
          limit: ConduitNumber.Optional,
          sort: ConduitString.Optional,
          search: ConduitString.Optional,
        },
        errors: [
          errors.REALM_NOT_FOUND,
          errors.REALM_MEMBERSHIP_TYPE_INVALID,
          errors.AUTHORIZATION_UNAVAILABLE,
        ],
        name: 'GetRealmMembers',
        description: 'Lists the home and guest users of a realm.',
      },
      new ConduitRouteReturnDefinition('GetRealmMembers', {
        members: [User.name],
        count: ConduitNumber.Required,
      }),
      this.getRealmMembers.bind(this),
    );
    routingManager.route(
      {
        path: '/realms/:teamId/guests',
        action: ConduitRouteActions.POST,
        urlParams: { teamId: ConduitObjectId.Required },
        bodyParams: { userIds: { type: [TYPE.ObjectId], required: true } },
        errors: [
          errors.REALMS_DISABLED,
          errors.REALM_NOT_FOUND,
          errors.USER_IDS_REQUIRED,
          errors.USER_IDS_INVALID,
          errors.GUESTS_NOT_ALLOWED,
          errors.LINK_CONFLICT,
          errors.AUTHORIZATION_UNAVAILABLE,
        ],
        name: 'AddRealmGuests',
        description: 'Adds existing users to a realm as guests.',
      },
      new ConduitRouteReturnDefinition('AddRealmGuests', {
        added: ConduitNumber.Required,
      }),
      this.addGuests.bind(this),
    );
    routingManager.route(
      {
        path: '/realms/:teamId/guests/:userId',
        action: ConduitRouteActions.DELETE,
        urlParams: {
          teamId: ConduitObjectId.Required,
          userId: ConduitObjectId.Required,
        },
        errors: [errors.REALM_NOT_FOUND, errors.USER_NOT_FOUND, errors.HOME_USER_REMOVAL],
        name: 'RemoveRealmGuest',
        description: 'Removes a guest from a realm and ends the sessions bound to it.',
      },
      new ConduitRouteReturnDefinition('RemoveRealmGuest', 'String'),
      this.removeGuest.bind(this),
    );
    routingManager.route(
      {
        path: '/users/:id/home-realm',
        action: ConduitRouteActions.POST,
        urlParams: { id: ConduitObjectId.Required },
        bodyParams: {
          // '' or 'global' moves the user to the global scope
          realmTeamId: ConduitString.Required,
          force: ConduitBoolean.Optional,
        },
        errors: [
          errors.REALMS_DISABLED,
          errors.USER_NOT_FOUND,
          errors.REALM_NOT_FOUND,
          errors.LINK_CONFLICT,
          errors.AUTHORIZATION_UNAVAILABLE,
        ],
        name: 'MoveUserHomeRealm',
        description:
          "Moves a user's home realm (an empty realmTeamId makes the user global). " +
          'force ends all sessions of the user.',
      },
      new ConduitRouteReturnDefinition('MoveUserHomeRealm', User.name),
      this.moveUserHomeRealm.bind(this),
    );
  }

  // -------------------------------------------------------------------------
  // helpers
  // -------------------------------------------------------------------------

  private assertEnabled() {
    if (!realmsEnabled()) throw new ModuleError(realmErrors.disabled);
  }

  private async findRealmTeam(teamId: string): Promise<Team> {
    const team = await Team.getInstance().findOne({ _id: teamId });
    if (!team?.realm?.enabled) throw new ModuleError(realmErrors.notFound);
    return team;
  }

  private loadSettings(teamId: string) {
    // oauthSecrets is select: false, the has* flags of the masked view need it
    return RealmSettings.getInstance().findOne(
      { team: teamId },
      { select: '+oauthSecrets' },
    );
  }

  private async countMembers(teamId: string) {
    const [home, guest] = await Promise.all([
      RealmMembership.getInstance().countDocuments({
        realm: teamId,
        membershipType: 'home',
      }),
      RealmMembership.getInstance().countDocuments({
        realm: teamId,
        membershipType: 'guest',
      }),
    ]);
    return { home, guest };
  }

  /** Contract `Realm`. `settings` undefined = load them, null = the realm has none. */
  private async buildRealm(team: Team, settings?: RealmSettings | null) {
    const stored =
      settings === undefined ? await this.loadSettings(String(team._id)) : settings;
    const counts = await this.countMembers(String(team._id));
    return toRealmDto(
      team,
      stored ?? { ...defaultRealmSettings(), active: false, team: String(team._id) },
      counts,
    );
  }

  private async routerHostUrl(): Promise<string | undefined> {
    if (this.oidc.getHostUrl) return this.oidc.getHostUrl();
    return (await this.grpcSdk.config.get('router'))?.hostUrl;
  }

  /** Read only when the write touches the OAuth server settings. */
  private hostUrl(params: Indexable): Promise<string | undefined> | undefined {
    return params.oauthServer === undefined ? undefined : this.routerHostUrl();
  }

  private notifyRealmChange(teamId: string) {
    notifyRealmChange(this.grpcSdk, teamId, this.onRealmChange);
  }

  private async hasRelationOn(userId: string, teamId: string): Promise<boolean> {
    const found = await requireAuthorization(this.grpcSdk).findRelation({
      subject: 'User:' + userId,
      resource: 'Team:' + teamId,
      limit: 1,
    });
    return !!found && found.relations.length > 0;
  }

  /** Drops a user's relations on the realm team and everything below it. */
  private async removeRelationsInRealm(userId: string, realmTeamId: string) {
    await deleteUserTeamRelations(
      this.grpcSdk,
      userId,
      await collectTeamSubtreeIds(realmTeamId),
    );
  }

  /** Ids of the users whose id, email or username matches the search text (capped). */
  private async findUserIdsBySearch(search: string): Promise<string[]> {
    if (search.match(/^[a-fA-F0-9]{24}$/)) return [search];
    const pattern = { $regex: `.*${escapeStringRegexp(search)}.*`, $options: 'i' };
    const matches = await User.getInstance().findMany(
      { $or: [{ email: pattern }, { username: pattern }] },
      { limit: 1000 },
    );
    return matches.map(user => String(user._id));
  }

  // -------------------------------------------------------------------------
  // reads
  // -------------------------------------------------------------------------

  async getRealms(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { search, sort } = call.request.params;
    const skip = call.request.params.skip ?? 0;
    const limit = call.request.params.limit ?? 25;

    const query: Indexable = { 'realm.enabled': true };
    if (!isNil(search) && search !== '') {
      const pattern = { $regex: `.*${escapeStringRegexp(search)}.*`, $options: 'i' };
      query['$or'] = [{ name: pattern }, { 'realm.slug': pattern }];
    }
    const teams = await Team.getInstance().findMany(query, { skip, limit, sort });
    const count = await Team.getInstance().countDocuments(query);
    const settings =
      teams.length > 0
        ? await RealmSettings.getInstance().findMany(
            { team: { $in: teams.map(team => String(team._id)) } },
            { select: '+oauthSecrets' },
          )
        : [];
    const settingsByTeam = new Map(settings.map(item => [String(item.team), item]));
    const realms = await Promise.all(
      teams.map(team =>
        this.buildRealm(team, settingsByTeam.get(String(team._id)) ?? null),
      ),
    );
    return { realms, count };
  }

  async getRealm(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const team = await this.findRealmTeam(call.request.params.teamId);
    return this.buildRealm(team);
  }

  async getRealmMembers(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { teamId, type, search, sort } = call.request.params;
    const skip = call.request.params.skip ?? 0;
    const limit = call.request.params.limit ?? 25;
    if (!isNil(type) && type !== '' && type !== 'home' && type !== 'guest') {
      throw new ModuleError(errors.REALM_MEMBERSHIP_TYPE_INVALID);
    }
    await this.findRealmTeam(teamId);

    const membershipQuery: Indexable = { realm: teamId };
    if (type === 'home' || type === 'guest') membershipQuery.membershipType = type;
    if (!isNil(search) && search !== '') {
      // narrow by user first, then page through the memberships of the matches
      const matchedIds = await this.findUserIdsBySearch(search);
      if (matchedIds.length === 0) return { members: [], count: 0 };
      membershipQuery.user = { $in: matchedIds };
    }
    // memberships are paged (a realm can have many users); `sort` applies to them, so
    // only the membership timestamps are honoured and the default is newest first
    const membershipSort =
      typeof sort === 'string' && /^-?(createdAt|updatedAt)$/.test(sort)
        ? sort
        : '-createdAt';
    const memberships = await RealmMembership.getInstance().findMany(membershipQuery, {
      skip,
      limit,
      sort: membershipSort,
    });
    const count = await RealmMembership.getInstance().countDocuments(membershipQuery);
    const typeByUser = new Map(
      memberships.map(membership => [String(membership.user), membership.membershipType]),
    );
    const loaded = await findUsersByIds(Array.from(typeByUser.keys()));
    const usersById = new Map(loaded.map(user => [String(user._id), user]));
    const users = memberships
      .map(membership => usersById.get(String(membership.user)))
      .filter((user): user is User => !!user);
    const members = await Promise.all(
      users.map(async user => {
        const relations = await requireAuthorization(this.grpcSdk).findRelation({
          subject: 'User:' + user._id,
          resource: 'Team:' + teamId,
          limit: 1,
        });
        return toRealmMember(
          user,
          relations?.relations[0]?.relation,
          typeByUser.get(String(user._id)),
        );
      }),
    );
    return { members, count };
  }

  // -------------------------------------------------------------------------
  // promote / update / demote
  // -------------------------------------------------------------------------

  async promote(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    this.assertEnabled();
    const params = call.request.params;
    const { teamId } = params;
    const team = await Team.getInstance().findOne({ _id: teamId });
    if (!team) throw new ModuleError(errors.TEAM_NOT_FOUND);
    assertTeamPromotable(team);
    const slug = assertValidSlug(params.slug, { reserved: true });
    // (nesting and slug availability are checked by promoteTeamToRealm)
    const { settings, oauthSecrets } = buildRealmSettingsWrite({
      base: defaultRealmSettings(),
      input: params,
      oauthServerContext: { slug, hostUrl: await this.hostUrl(params) },
    });
    await assertRealmTeamIds(settings.policies.guests.allowedHomeRealms, teamId);
    await assertConnectionsExist(connectionIdsOf(settings.strategies));

    const promoted = await promoteTeamToRealm(
      this.grpcSdk,
      team,
      { slug, settings, oauthSecrets },
      { onRealmChange: this.onRealmChange },
    );
    // after the write: the reconciler only mints keys once a realm row enables the server
    if (settings.oauthServer?.enabled) await this.oidc.ensureOidcSigningKeys?.();
    return this.buildRealm(promoted);
  }

  async updateRealm(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    this.assertEnabled();
    const params = call.request.params;
    const { teamId } = params;
    const team = await this.findRealmTeam(teamId);
    const stored = await this.loadSettings(teamId);
    if (!stored) throw new ModuleError(realmErrors.notFound);

    const currentSlug = team.realm?.slug;
    const newSlug = resolveSlugChange(
      currentSlug,
      params.slug,
      params.force,
      stored.oauthServer,
    );
    const { settings, oauthSecrets } = buildRealmSettingsWrite({
      base: stored,
      baseSecrets: stored.oauthSecrets,
      input: params,
      oauthServerContext: {
        slug: newSlug ?? currentSlug ?? '',
        hostUrl: await this.hostUrl(params),
      },
    });
    if (newSlug) {
      assertValidSlug(newSlug, { reserved: true });
      await assertSlugAvailable(newSlug, teamId);
    }
    if (params.policies?.guests?.allowedHomeRealms !== undefined) {
      await assertRealmTeamIds(settings.policies.guests.allowedHomeRealms, teamId);
    }
    if (params.strategies?.connections !== undefined) {
      await assertConnectionsExist(connectionIdsOf(settings.strategies));
    }

    try {
      if (newSlug) {
        await Team.getInstance().findByIdAndUpdate(teamId, {
          realm: { enabled: true, slug: newSlug },
        });
        await assertSlugUniqueAfterWrite(newSlug, teamId);
      }
      await RealmSettings.getInstance().findByIdAndUpdate(stored._id, {
        active: settings.active,
        strategies: settings.strategies,
        registration: settings.registration,
        policies: settings.policies,
        linking: settings.linking,
        oauthServer: settings.oauthServer,
        oauthSecrets,
      } as Indexable);
    } catch (e) {
      if (newSlug) {
        await Team.getInstance()
          .findByIdAndUpdate(teamId, { realm: { enabled: true, slug: currentSlug } })
          .catch(err => ConduitGrpcSdk.Logger.error(err as Error));
      }
      this.notifyRealmChange(teamId);
      throw e;
    }
    if (stored.oauthServer?.enabled && !settings.oauthServer?.enabled) {
      await revokeRealmGrants(teamId);
    }
    if (settings.oauthServer?.enabled) await this.oidc.ensureOidcSigningKeys?.();
    this.notifyRealmChange(teamId);
    const updated = await Team.getInstance().findOne({ _id: teamId });
    return this.buildRealm(updated!);
  }

  async resetOAuthIssuer(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    this.assertEnabled();
    const { teamId } = call.request.params;
    const team = await this.findRealmTeam(teamId);
    const stored = await this.loadSettings(teamId);
    if (!stored) throw new ModuleError(realmErrors.notFound);
    const current = oauthServerSettingsOf(stored.oauthServer);
    if (!current.enabled && current.issuer === '') {
      throw new ModuleError(errors.OAUTH_SERVER_NOT_ENABLED);
    }
    const slug = team.realm?.slug ?? '';
    if (slug === '' || isReservedOidcSlug(slug)) {
      throw new ModuleError({
        ...errors.REALM_SLUG_INVALID,
        message: `The realm slug "${slug}" cannot be used in an OAuth issuer`,
      });
    }
    const hostUrl = await this.routerHostUrl();
    const hostError = issuerHostUrlError(hostUrl);
    if (hostError) {
      throw new ModuleError({ ...errors.OAUTH_ISSUER_HOST_INVALID, message: hostError });
    }
    const issuer = realmIssuer(hostUrl, slug);
    await RealmSettings.getInstance().findByIdAndUpdate(stored._id, {
      oauthServer: { ...current, issuer },
    } as Indexable);
    const revokedGrants = await revokeRealmGrants(teamId);
    this.notifyRealmChange(teamId);
    return { issuer, previousIssuer: current.issuer, revokedGrants };
  }

  async demoteRealm(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { teamId, force } = call.request.params;
    await this.findRealmTeam(teamId);

    const homeUserCount = await User.getInstance().countDocuments({ homeRealm: teamId });
    const homeMembershipCount = await RealmMembership.getInstance().countDocuments({
      realm: teamId,
      membershipType: 'home',
    });
    const homeUsers = Math.max(homeUserCount, homeMembershipCount);
    if (homeUsers > 0 && force !== true) {
      throw new ModuleError(errors.REALM_HAS_HOME_USERS);
    }

    let blockedUsers = 0;
    const steps: Record<DemoteStep, () => Promise<void>> = {
      // the home users cannot authenticate anywhere else: block them first
      blockHomeUsers: async () => {
        if (homeUsers === 0) return;
        const homeUserIds: string[] = [];
        const pageSize = 500;
        for (let skip = 0; ; skip += pageSize) {
          const page = await User.getInstance().findMany(
            { homeRealm: teamId },
            { skip, limit: pageSize },
          );
          homeUserIds.push(...page.map(user => String(user._id)));
          if (page.length < pageSize) break;
        }
        for (const batch of chunk(homeUserIds)) {
          await User.getInstance().updateMany({ _id: { $in: batch } }, { active: false });
          await deleteSessionTokens({ user: { $in: batch } }, 'realm demotion');
        }
        blockedUsers = homeUserIds.length;
      },
      deleteMemberships: async () => {
        await RealmMembership.getInstance().deleteMany({ realm: teamId });
      },
      deleteSettings: async () => {
        await RealmSettings.getInstance().deleteMany({ team: teamId });
      },
      deleteOAuthClients: async () => {
        await OAuthClient.getInstance().deleteMany({ realm: teamId });
        await revokeRealmGrants(teamId);
      },
      // the slug is released with an explicit null: nested objects are flattened columns
      // on SQL and a write only touches the leaves it defines
      flipTeam: async () => {
        await Team.getInstance().findByIdAndUpdate(teamId, {
          realm: { enabled: false, slug: null },
        } as Indexable);
      },
      publish: async () => this.notifyRealmChange(teamId),
      // last: the realm no longer resolves, so no session can be minted after the sweep
      sweepRealmTokens: async () => {
        await deleteSessionTokens({ realm: teamId }, 'realm demotion');
      },
    };
    for (const step of DEMOTE_STEPS) await steps[step]();
    return { message: 'Realm removed', blockedUsers };
  }

  // -------------------------------------------------------------------------
  // guests and home realm
  // -------------------------------------------------------------------------

  async addGuests(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    this.assertEnabled();
    const { teamId, userIds } = call.request.params;
    await this.findRealmTeam(teamId);
    if (!Array.isArray(userIds) || userIds.length === 0) {
      throw new ModuleError(errors.USER_IDS_REQUIRED);
    }
    const uniqueIds = Array.from(new Set<string>(userIds.map(String)));
    const users = await findUsersByIds(uniqueIds);
    if (users.length !== uniqueIds.length) {
      throw new ModuleError(errors.USER_IDS_INVALID);
    }
    // home users are not guests of their own realm
    const candidates = users.filter(user => String(user.homeRealm ?? '') !== teamId);
    const existing = new Set<string>();
    for (const batch of chunk(candidates.map(user => String(user._id)))) {
      const found = await RealmMembership.getInstance().findMany({
        realm: teamId,
        user: { $in: batch },
      });
      found.forEach(membership => existing.add(String(membership.user)));
    }
    const toAdd = candidates.filter(user => !existing.has(String(user._id)));

    const settings = await RealmSettings.getInstance().findOne({ team: teamId });
    if (settings) {
      const rejected = toAdd.filter(
        user =>
          !evaluateGuestAllowed(
            settings.policies,
            user.homeRealm ? String(user.homeRealm) : null,
          ).allowed,
      );
      if (rejected.length > 0) throw guestsNotAllowedError(rejected, 'add');
    }
    // one principal per identifier in the realm, judged before anything is written
    await assertRealmPrincipalsFree(teamId, toAdd);
    for (const user of toAdd) {
      const userId = String(user._id);
      await grantRealmMembership(this.grpcSdk, {
        userId,
        realmTeamId: teamId,
        type: 'guest',
        // keep the role of a user who already holds a relation on the realm team
        role: (await this.hasRelationOn(userId, teamId)) ? undefined : 'member',
        enforceGuestPolicy: true,
      });
    }
    return { added: toAdd.length };
  }

  async removeGuest(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { teamId, userId } = call.request.params;
    await this.findRealmTeam(teamId);
    const user = await User.getInstance().findOne({ _id: userId });
    if (!user) throw new ModuleError(errors.USER_NOT_FOUND);
    if (String(user.homeRealm ?? '') === teamId) {
      throw new ModuleError(errors.HOME_USER_REMOVAL);
    }
    // a home membership is refused by revokeRealmMembership as well
    await revokeRealmMembership(this.grpcSdk, {
      userId,
      realmTeamId: teamId,
      removeRelations: true,
    });
    await this.removeRelationsInRealm(userId, teamId);
    return 'OK';
  }

  async moveUserHomeRealm(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    this.assertEnabled();
    const { id, realmTeamId, force } = call.request.params;
    const user = await User.getInstance().findOne({ _id: id });
    if (!user) throw new ModuleError(errors.USER_NOT_FOUND);

    const targetId: string | null =
      isNil(realmTeamId) || realmTeamId === '' || realmTeamId === 'global'
        ? null
        : String(realmTeamId);
    const oldId = user.homeRealm ? String(user.homeRealm) : null;
    if (targetId) await this.findRealmTeam(targetId);
    const userId = String(user._id);

    if (targetId !== oldId) {
      // judged before anything is written: the user becomes a home account of the target
      // (the global scope when there is none), so its identifiers must be free there
      await assertRealmPrincipalsFree(targetId, [user]);
      const oldPlan = oldId
        ? planOldHomeMembership(
            (await RealmSettings.getInstance().findOne({ team: oldId }))?.policies,
            targetId,
          )
        : null;
      if (targetId) await this.makeHomeMember(userId, targetId);
      if (oldId && oldPlan === 'guest') {
        await this.grpcSdk.database!.withOptionalTransaction(async db => {
          await User.getInstance().findByIdAndUpdate(
            userId,
            { homeRealm: targetId },
            { transaction: db },
          );
          // the old realm keeps the user as a guest
          await RealmMembership.getInstance().updateMany(
            { user: userId, realm: oldId },
            { membershipType: 'guest' },
            { transaction: db },
          );
        });
      } else {
        await User.getInstance().findByIdAndUpdate(userId, { homeRealm: targetId });
      }
    }
    // The rest also runs for a user who is there already: an earlier move may have failed
    // after it changed the home realm. A user with a home realm has no global sessions.
    if (targetId) await revokeRealmlessTokens([userId]);
    if (force === true) {
      await deleteSessionTokens({ user: userId }, 'home realm move');
    }
    invalidateRealmCache();
    await this.leaveFormerHomeRealms(userId, oldId, targetId);
    return (await User.getInstance().findOne({ _id: id }))!;
  }

  /**
   * Ends the home memberships of realms that are no longer the user's home. A membership
   * gives no access there and goes last, so it is found again when a step fails.
   */
  private async leaveFormerHomeRealms(
    userId: string,
    oldRealm: string | null,
    homeRealm: string | null,
  ) {
    const memberships = await RealmMembership.getInstance().findMany(
      { user: userId, membershipType: 'home' },
      { readPreference: 'primary' },
    );
    const former = new Set(memberships.map(({ realm }) => String(realm)));
    if (oldRealm) former.add(oldRealm);
    if (homeRealm) former.delete(homeRealm);
    for (const realmTeamId of former) {
      const settings = await RealmSettings.getInstance().findOne({ team: realmTeamId });
      if (planOldHomeMembership(settings?.policies, homeRealm) === 'guest') {
        await RealmMembership.getInstance().updateMany(
          { user: userId, realm: realmTeamId },
          { membershipType: 'guest' },
        );
        continue;
      }
      await endRealmSessions(userId, realmTeamId);
      await this.removeRelationsInRealm(userId, realmTeamId);
      await revokeRealmMembership(this.grpcSdk, {
        userId,
        realmTeamId,
        allowHome: true,
      });
    }
  }

  /** A guest of the realm is converted in place, anybody else gets a new membership. */
  private async makeHomeMember(userId: string, realmTeamId: string) {
    const membership = await RealmMembership.getInstance().findOne({
      user: userId,
      realm: realmTeamId,
    });
    if (membership && membership.membershipType !== 'home') {
      await RealmMembership.getInstance().updateOne(
        { user: userId, realm: realmTeamId },
        { membershipType: 'home' },
      );
      return;
    }
    // a home membership is there when an earlier move failed: its relation may be missing
    await grantRealmMembership(this.grpcSdk, {
      userId,
      realmTeamId,
      type: 'home',
      role: (await this.hasRelationOn(userId, realmTeamId)) ? undefined : 'member',
    });
  }
}

import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteReturnDefinition,
  DatabaseOperations,
  hasConduitCode,
  Indexable,
  ParsedRouterRequest,
  Query,
  TYPE,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';

import {
  ConduitBoolean,
  ConduitJson,
  ConduitNumber,
  ConduitObjectId,
  ConduitString,
  ConfigController,
  ModuleError,
  RoutingManager,
} from '@conduitplatform/module-tools';
import { Team, Token, User } from '../models/index.js';
import { Config } from '../config/index.js';
import { Team as TeamAuthz } from '../authz/index.js';
import { TeamInviteTemplate } from '../templates/index.js';
import { AuthUtils } from '../utils/index.js';
import { assertEmailAllowed } from '../utils/emailRestrictions.js';
import { invalidateTeamClaims } from '../utils/teamClaims.js';
import {
  addUserToTeamWithRealm,
  assertInviteeAllowed,
  assertTeamDeletable,
  assertTeamMembersRemovable,
  deleteTeamAndDetachChildren,
  decorateMembershipType,
  requireAuthorization,
  revokeOrphanedGuests,
} from '../utils/teamRealm.js';
import { errors } from '../errors.js';
import { ANONYMOUS_DENIED_ERRORS, SESSION_AUTH_ERRORS } from './utils.js';
import { IAuthenticationStrategy } from '../interfaces/index.js';
import { OAUTH_CALLBACK, TokenType } from '../constants/index.js';
import { v4 as uuid } from 'uuid';
import { isEmpty, isNil } from 'lodash-es';

/**
 * Invitation user data is applied to the account that accepts the invitation, so it is held
 * to the same rules as registration data: extension fields only, no protected fields.
 */
export function assertInviteUserData(userData: unknown): void {
  if (isNil(userData)) return;
  try {
    AuthUtils.checkUserData(userData as Indexable);
  } catch (error) {
    if (hasConduitCode(error, errors.USER_DATA_INVALID)) {
      throw new ModuleError({
        ...errors.USER_DATA_INVALID,
        message:
          'Invitation userData may only contain extension fields (no built-in or protected user fields, operators or dotted keys)',
      });
    }
    throw error;
  }
}

// relations defined on the Team resource; the only values accepted as a team role
const TEAM_ROLES: string[] = TeamAuthz.relations.map(relation => relation.name);

const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;

// page bounds for list endpoints: non-finite or non-positive values fall back to the
// default, the limit is capped and skip is never negative
function clampPage(skip: unknown, limit: unknown) {
  const parsedLimit = Number(limit);
  const parsedSkip = Number(skip);
  return {
    skip: Number.isFinite(parsedSkip) && parsedSkip > 0 ? Math.floor(parsedSkip) : 0,
    limit:
      Number.isFinite(parsedLimit) && parsedLimit >= 1
        ? Math.min(Math.floor(parsedLimit), MAX_PAGE_SIZE)
        : DEFAULT_PAGE_SIZE,
  };
}

function assertTeamRole(role: string | undefined) {
  if (role && !TEAM_ROLES.includes(role)) {
    throw new ModuleError(errors.REQUEST_INVALID, `unknown team role: ${role}`);
  }
}

// owners of the team, directly or through an owning parent team; deleteOwners
// resolves to exactly that set ('owner', 'owner->deleteOwners')
async function assertTeamOwner(grpcSdk: ConduitGrpcSdk, subject: string, teamId: string) {
  const allowed = await requireAuthorization(grpcSdk).can({
    subject,
    actions: ['deleteOwners'],
    resource: 'Team:' + teamId,
  });
  if (!allowed.allow) {
    throw new ModuleError(errors.TEAM_PERMISSION_DENIED);
  }
}

// only owners of the team can grant the owner role
async function assertCanGrantOwnerRole(
  grpcSdk: ConduitGrpcSdk,
  subject: string,
  teamId: string,
  role: string | undefined,
) {
  if (role !== 'owner') return;
  await assertTeamOwner(grpcSdk, subject, teamId);
}

export class TeamsHandler implements IAuthenticationStrategy {
  private static _instance?: TeamsHandler;
  private initialized = false;
  private _teamInviteEmailDispose: (() => void) | null = null;

  private constructor(private readonly grpcSdk: ConduitGrpcSdk) {}

  public get isActive() {
    return this.initialized;
  }

  public static getInstance(grpcSdk?: ConduitGrpcSdk) {
    if (TeamsHandler._instance) return TeamsHandler._instance;
    if (!grpcSdk) throw new Error('GrpcSdk not provided');
    TeamsHandler._instance = new TeamsHandler(grpcSdk);
    return TeamsHandler._instance;
  }

  async inviteValidation(invitationToken: string, email?: string) {
    if (!this.initialized) {
      ConduitGrpcSdk.Logger.error('TeamsHandler not initialized');
      return false;
    }
    if (!invitationToken) return false;
    const inviteToken = await Token.getInstance().findOne(
      {
        tokenType: TokenType.TEAM_INVITE_TOKEN,
        token: invitationToken,
      },
      { readPreference: 'primary' },
    );
    if (!inviteToken) {
      return false;
    }
    if (
      inviteToken.data.email &&
      (!email || email !== inviteToken.data.email) &&
      !ConfigController.getInstance().config.teams.allowEmailMismatchForInvites
    ) {
      return false;
    }
    const team = await Team.getInstance().findOne({ _id: inviteToken!.data.teamId });
    if (!team) {
      return false;
    }
    return true;
  }

  async verifyUserViaInvitation(invitationToken: string, email: string) {
    if (!this.initialized) {
      ConduitGrpcSdk.Logger.error('TeamsHandler not initialized');
      return false;
    }
    if (!invitationToken) return false;
    const inviteToken = await Token.getInstance().findOne(
      {
        tokenType: TokenType.TEAM_INVITE_TOKEN,
        token: invitationToken,
      },
      { readPreference: 'primary' },
    );
    if (!inviteToken) {
      return false;
    }
    if (!inviteToken.data.email) {
      return false;
    }
    // only the address the invitation was issued to can be marked as verified
    return !!email && inviteToken.data.email === email;
  }

  async addUserToTeam(user: User, invitationToken: string) {
    if (!this.initialized) return;
    if (!invitationToken) {
      throw new ModuleError(errors.TEAM_INVITE_NOT_FOUND);
    }
    const inviteToken = await Token.getInstance().findOne(
      {
        tokenType: TokenType.TEAM_INVITE_TOKEN,
        token: invitationToken,
      },
      { readPreference: 'primary' },
    );
    if (!inviteToken) {
      throw new ModuleError(errors.TEAM_INVITE_NOT_FOUND);
    }
    if (inviteToken.data.email) {
      const emailMatches = !!user.email && user.email === inviteToken.data.email;
      const mismatchAllowed =
        !!ConfigController.getInstance().config.teams.allowEmailMismatchForInvites;
      // an email-bound invitation is accepted by the verified owner of that address; an
      // unverified holder of the address is treated like any other user (accepted only
      // when `allowEmailMismatchForInvites` is on)
      const verifiedOwner = emailMatches && user.isVerified === true;
      if (!verifiedOwner && !mismatchAllowed) {
        throw new ModuleError(errors.TEAM_INVITE_EMAIL_MISMATCH);
      }
    }
    const team = await Team.getInstance().findOne({ _id: inviteToken!.data.teamId });
    if (!team) {
      throw new ModuleError(errors.TEAM_NOT_FOUND);
    }
    // invitations issued before roles were checked at creation are checked here; a
    // user-issued owner invitation needs an inviter who can grant that role
    assertTeamRole(inviteToken.data.role);
    if (inviteToken.user) {
      await assertCanGrantOwnerRole(
        this.grpcSdk,
        'User:' + String(inviteToken.user),
        String(team._id),
        inviteToken.data.role,
      );
    }
    // a team inside a realm: writes the realm membership (guest policy applies) first
    // (client path: an existing user is never re-homed, a new registration through an
    // invite already got the realm as home from the registration)
    await addUserToTeamWithRealm(this.grpcSdk, {
      teamId: String(team._id),
      userId: String(user._id),
      role: inviteToken!.data.role,
      mode: 'client',
    });
    if (inviteToken.data.email) {
      await Token.getInstance().deleteOne({ _id: inviteToken!._id });
    }
  }

  async getUserInvites(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { email, isVerified } = call.request.context.user;
    // invitations are listed only for a verified, non-empty address
    if (typeof email !== 'string' || email.length === 0 || isVerified !== true) {
      return { invites: [] };
    }
    const invites = await Token.getInstance().findMany({
      tokenType: TokenType.TEAM_INVITE_TOKEN,
      'data.email': email,
    } as Query<Token>);
    return {
      invites: invites.map(invite => ({
        teamId: invite.data.teamId,
        invitationToken: invite.token,
        role: invite.data.role,
      })),
    };
  }

  async addUserToTeamRequest(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { teamId, userId, role } = call.request.params;
    const { user } = call.request.context;
    const config: Config = ConfigController.getInstance().config;
    const allowed = await requireAuthorization(this.grpcSdk).can({
      subject: 'User:' + user._id,
      actions: ['invite'],
      resource: 'Team:' + teamId,
    });
    if (!allowed.allow || !config.teams.allowAddWithoutInvite) {
      throw new ModuleError(errors.TEAM_ADD_WITHOUT_INVITE_DENIED);
    }
    assertTeamRole(role);
    await assertCanGrantOwnerRole(this.grpcSdk, 'User:' + user._id, teamId, role);
    const userToAdd = await User.getInstance().findOne({ _id: userId });
    if (!userToAdd) {
      throw new ModuleError(errors.USER_NOT_FOUND);
    }
    await addUserToTeamWithRealm(this.grpcSdk, {
      teamId,
      userId,
      role: role || 'member',
      mode: 'client',
    });
    return 'User added to team';
  }

  async addUserToDefault(user: User) {
    if (!this.initialized) return;
    const config: Config = ConfigController.getInstance().config;
    if (!config.teams.enableDefaultTeam) return;
    const team = await Team.getInstance().findOne({ isDefault: true });
    if (!team) {
      return;
    }
    await requireAuthorization(this.grpcSdk).createRelation({
      subject: 'User:' + user._id,
      relation: 'member',
      resource: 'Team:' + team._id,
    });
    await invalidateTeamClaims([String(user._id)]);
  }

  createUserInvitation(
    invite: {
      teamId: string;
      role?: string;
      email?: string;
      inviter: User;
      userData?: Indexable;
    },
    db?: DatabaseOperations,
  ) {
    return Token.getInstance().create(
      {
        tokenType: TokenType.TEAM_INVITE_TOKEN,
        token: uuid(),
        data: {
          teamId: invite.teamId,
          role: invite.role || 'member',
          email: invite.email,
          userData: invite.userData,
        },
        user: invite.inviter._id,
      },
      db ? { transaction: db } : undefined,
    );
  }

  async acceptInvite(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { user } = call.request.context;
    const { invitationToken } = call.request.params;
    await this.addUserToTeam(user, invitationToken);
    return 'OK';
  }

  async getInvitationTokenUserData(
    call: ParsedRouterRequest,
  ): Promise<UnparsedRouterResponse> {
    const { invitationToken } = call.request.params;
    if (!invitationToken) {
      throw new ModuleError(errors.TEAM_INVITE_NOT_FOUND);
    }
    const inviteToken = await Token.getInstance().findOne(
      {
        tokenType: TokenType.TEAM_INVITE_TOKEN,
        token: invitationToken,
      },
      { readPreference: 'primary' },
    );
    if (!inviteToken) {
      throw new ModuleError(errors.TEAM_INVITE_NOT_FOUND);
    }
    return {
      email: inviteToken.data.email,
      userData: inviteToken.data.userData ?? {},
    };
  }

  async createTeam(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { user } = call.request.context;
    const { name, parentTeam, addCreatorToTeam } = call.request.params;

    if (parentTeam) {
      const allowed = await requireAuthorization(this.grpcSdk).can({
        subject: 'User:' + user._id,
        actions: ['edit'],
        resource: 'Team:' + parentTeam,
      });
      if (!allowed.allow) {
        throw new ModuleError(errors.TEAM_PERMISSION_DENIED);
      }
    }
    const existingTeam = await Team.getInstance().findOne(
      parentTeam ? { name, parentTeam } : { name },
    );
    if (existingTeam) {
      throw new ModuleError(errors.TEAM_EXISTS);
    }

    const team = await Team.getInstance().create({
      name,
      parentTeam: parentTeam || null,
      isDefault: false,
    });

    if (parentTeam) {
      await requireAuthorization(this.grpcSdk).createRelation({
        subject: 'Team:' + parentTeam,
        relation: 'owner',
        resource: 'Team:' + team._id,
      });
    }
    if (!parentTeam || addCreatorToTeam) {
      await requireAuthorization(this.grpcSdk).createRelation({
        subject: 'User:' + user._id,
        relation: 'owner',
        resource: 'Team:' + team._id,
      });
      await invalidateTeamClaims([String(user._id)]);
    }

    return team;
  }

  async deleteTeam(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { user } = call.request.context;
    const { teamId } = call.request.params;
    if (!call.request.context.jwtPayload.sudo) {
      throw new ModuleError(errors.SUDO_REQUIRED);
    }
    const existingTeam = await Team.getInstance().findOne({ _id: teamId });
    if (!existingTeam) {
      throw new ModuleError(errors.TEAM_NOT_FOUND);
    }

    const can = await requireAuthorization(this.grpcSdk).can({
      subject: 'User:' + user._id,
      actions: ['delete'],
      resource: 'Team:' + teamId,
    });
    if (!can.allow) {
      throw new ModuleError(errors.TEAM_PERMISSION_DENIED);
    }
    assertTeamDeletable(existingTeam);
    await deleteTeamAndDetachChildren(this.grpcSdk, existingTeam);
    return 'Deleted';
  }

  async updateTeam(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { user } = call.request.context;
    const { teamId } = call.request.urlParams;
    const { name } = call.request.bodyParams;
    const existingTeam = await Team.getInstance().findOne({ _id: teamId });
    if (!existingTeam) {
      throw new ModuleError(errors.TEAM_NOT_FOUND);
    }

    const can = await requireAuthorization(this.grpcSdk).can({
      subject: 'User:' + user._id,
      actions: ['edit'],
      resource: 'Team:' + teamId,
    });
    if (!can.allow) {
      throw new ModuleError(errors.TEAM_PERMISSION_DENIED);
    }
    const team = await Team.getInstance().findByIdAndUpdate(teamId, { name });
    return team!;
  }

  async removeTeamMembers(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { user } = call.request.context;
    const { teamId, members } = call.request.params;
    const targetTeam = await Team.getInstance().findOne({ _id: teamId });
    if (!targetTeam) {
      throw new ModuleError(errors.TEAM_NOT_FOUND);
    }
    if (!members || members.length === 0) {
      throw new ModuleError(errors.USER_IDS_REQUIRED);
    }
    if (members.indexOf(user._id) !== -1) {
      throw new ModuleError(errors.TEAM_SELF_REMOVAL);
    }
    const existingUsers = await User.getInstance().findMany({
      _id: { $in: members },
    });
    if (existingUsers.length !== members.length) {
      throw new ModuleError(errors.USER_IDS_INVALID);
    }
    const allowed = await requireAuthorization(this.grpcSdk).can({
      subject: 'User:' + user._id,
      actions: ['edit'],
      resource: 'Team:' + teamId,
    });
    if (!allowed.allow) {
      throw new ModuleError(errors.TEAM_PERMISSION_DENIED);
    }
    // the home users of a realm cannot be removed from the realm team itself
    await assertTeamMembersRemovable(targetTeam, members.map(String));
    let deletionError = false;
    const removedMembers: string[] = [];
    try {
      for (const member of members) {
        const memberRoles = await this.findMemberRoles(String(member), teamId);
        if (memberRoles.length === 0) {
          continue;
        }
        if (memberRoles.includes('owner')) {
          const allowed = await requireAuthorization(this.grpcSdk).can({
            subject: 'User:' + user._id,
            actions: ['deleteOwners'],
            resource: 'Team:' + teamId,
          });
          if (!allowed.allow) {
            deletionError = true;
            continue;
          }
        }
        await requireAuthorization(this.grpcSdk).deleteAllRelations({
          subject: 'User:' + member,
          resource: 'Team:' + teamId,
        });
        removedMembers.push(String(member));
      }
    } finally {
      await invalidateTeamClaims(removedMembers);
    }
    await revokeOrphanedGuests(this.grpcSdk, teamId, removedMembers);
    if (deletionError) {
      throw new ModuleError(errors.TEAM_MEMBER_REMOVAL_DENIED);
    }
    return 'Users removed from team';
  }

  // every relation the user holds on the team, paging through all results
  private async findMemberRoles(member: string, teamId: string): Promise<string[]> {
    const pageSize = MAX_PAGE_SIZE;
    const roles: string[] = [];
    let skip = 0;
    for (;;) {
      const page = await requireAuthorization(this.grpcSdk).findRelation({
        subject: 'User:' + member,
        resource: 'Team:' + teamId,
        skip,
        limit: pageSize,
      });
      if (!page || page.relations.length === 0) break;
      roles.push(...page.relations.map(r => r.relation));
      skip += page.relations.length;
      if (skip >= (page.count ?? 0) || page.relations.length < pageSize) break;
    }
    return roles;
  }

  async getTeamMembers(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { user } = call.request.context;
    const { teamId, search, sort, populate } = call.request.params;
    const { skip, limit } = clampPage(
      call.request.params?.skip,
      call.request.params?.limit,
    );

    const allowed = await requireAuthorization(this.grpcSdk).can({
      subject: 'User:' + user._id,
      actions: ['viewMembers'],
      resource: 'Team:' + teamId,
    });
    if (!allowed.allow) {
      throw new ModuleError(errors.TEAM_PERMISSION_DENIED);
    }
    const relations = await requireAuthorization(this.grpcSdk).findRelation({
      resource: 'Team:' + teamId,
      subjectType: 'User',
    });
    if (!relations || relations.relations.length === 0) {
      return { members: [], count: 0 };
    }

    const { members, count } = await AuthUtils.fetchMembers({
      relations,
      search,
      skip,
      limit,
      sort,
      populate,
    });
    await decorateMembershipType(members, teamId);
    return { members: members, count };
  }

  async getTeam(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { user } = call.request.context;
    const { teamId, populate } = call.request.params;
    const allowed = await requireAuthorization(this.grpcSdk).can({
      subject: 'User:' + user._id,
      actions: ['read'],
      resource: 'Team:' + teamId,
    });
    if (!allowed.allow) {
      const relations = await requireAuthorization(this.grpcSdk).findRelation({
        subject: 'User:' + user._id,
        resource: 'Team:' + teamId,
        skip: 0,
        limit: 1,
      });
      if (!relations || relations.relations.length === 0) {
        throw new ModuleError(errors.TEAM_PERMISSION_DENIED);
      }
    }
    const team: Team | null = await Team.getInstance().findOne(
      { _id: teamId },
      { populate },
    );
    return team || 'Team not found';
  }

  async getUserTeams(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { user } = call.request.context;
    const { search, sort, populate } = call.request.params;
    const { skip, limit } = clampPage(
      call.request.params?.skip,
      call.request.params?.limit,
    );

    const relations = await requireAuthorization(this.grpcSdk).findRelation({
      subject: 'User:' + user._id,
      resourceType: 'Team',
      skip,
      limit,
    });
    if (!relations || relations.relations.length === 0) {
      return { teams: [], count: 0 };
    }
    const { teams, count } = await AuthUtils.fetchUserTeams({
      relations,
      search,
      skip,
      limit,
      sort,
      populate,
    });
    return { teams: teams, count };
  }

  async getSubTeams(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { user } = call.request.context;
    const { teamId, search, sort, populate } = call.request.params;
    const { skip, limit } = clampPage(
      call.request.params?.skip,
      call.request.params?.limit,
    );

    const allowed = await requireAuthorization(this.grpcSdk).can({
      subject: 'User:' + user._id,
      actions: ['viewSubTeams'],
      resource: 'Team:' + teamId,
    });
    if (!allowed.allow) {
      throw new ModuleError(errors.TEAM_PERMISSION_DENIED);
    }
    const relations = await requireAuthorization(this.grpcSdk).findRelation({
      subject: 'Team:' + teamId,
      relation: 'owner',
      resourceType: 'Team',
      skip,
      limit,
    });

    if (!relations || relations.relations.length === 0) {
      return { teams: [], count: 0 };
    }
    const { teams, count } = await AuthUtils.fetchUserTeams({
      relations,
      search,
      skip,
      limit,
      sort,
      populate,
    });
    return { teams, count };
  }

  async userInvite(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { user } = call.request.context;
    const { teamId, email, role, redirectUri, userData } = call.request.params;
    const config: Config = ConfigController.getInstance().config;
    if (!config.teams.invites.enabled) {
      throw new ModuleError(errors.TEAM_INVITES_DISABLED);
    }
    const team = await Team.getInstance().findOne({ _id: teamId });
    if (!team) {
      throw new ModuleError(errors.TEAM_NOT_FOUND);
    }
    const existingUser = await User.getInstance().findOne({ _id: user._id });
    if (!existingUser) {
      throw new ModuleError(errors.USER_NOT_FOUND);
    }
    const can = await requireAuthorization(this.grpcSdk).can({
      subject: 'User:' + user._id,
      actions: ['invite'],
      resource: 'Team:' + teamId,
    });
    if (!can.allow) {
      throw new ModuleError(errors.TEAM_PERMISSION_DENIED);
    }
    assertTeamRole(role);
    assertInviteUserData(userData);
    await assertCanGrantOwnerRole(this.grpcSdk, 'User:' + user._id, teamId, role);
    if (email) {
      assertEmailAllowed(email);
      // a realm that refuses guests cannot invite existing users of other realms
      await assertInviteeAllowed(teamId, email);
    }

    const invitation = await this.grpcSdk.database!.withOptionalTransaction(async db => {
      // Delete any existing invite for the same email and team
      if (typeof email === 'string' && email.length > 0) {
        await Token.getInstance().deleteOne(
          {
            tokenType: TokenType.TEAM_INVITE_TOKEN,
            'data.teamId': teamId,
            'data.email': email,
          } as Query<Token>,
          { transaction: db },
        );
      }

      return this.createUserInvitation(
        {
          teamId,
          email,
          role,
          inviter: user,
          userData,
        },
        db,
      );
    });
    if (email && config.teams.invites.sendEmail && this.grpcSdk.isAvailable('email')) {
      let link = !isEmpty(redirectUri)
        ? AuthUtils.validateRedirectUri(redirectUri)
        : config.teams.invites.inviteUrl;
      link += `?invitationToken=${invitation.token}`;

      await this.grpcSdk
        .emailProvider!.sendEmail('TeamInvite', {
          email: email,
          variables: {
            link,
            teamName: team.name,
            inviterName: user.name,
            userData,
          },
        })
        .catch(e => {
          ConduitGrpcSdk.Logger.error(e);
        });
    }
    return invitation.token;
  }

  async deleteInvitation(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { user } = call.request.context;
    const { teamId } = call.request.urlParams;
    const { email } = call.request.queryParams;
    const config: Config = ConfigController.getInstance().config;
    if (!config.teams.invites.enabled) {
      throw new ModuleError(errors.TEAM_INVITES_DISABLED);
    }
    const team = await Team.getInstance().findOne({ _id: teamId });
    if (!team) {
      throw new ModuleError(errors.TEAM_NOT_FOUND);
    }

    const can = await requireAuthorization(this.grpcSdk).can({
      subject: 'User:' + user._id,
      actions: ['invite'],
      resource: 'Team:' + teamId,
    });
    if (!can.allow) {
      throw new ModuleError(errors.TEAM_PERMISSION_DENIED);
    }

    // only email-bound invitations are removed here; persistent invitations are
    // removed by token
    if (typeof email === 'string' && email.length > 0) {
      await Token.getInstance().deleteOne({
        tokenType: TokenType.TEAM_INVITE_TOKEN,
        'data.teamId': teamId,
        'data.email': email,
      } as Query<Token>);
    }

    return 'OK';
  }

  async getTeamInvites(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { user } = call.request.context;
    const { teamId } = call.request.urlParams;
    const { skip, limit } = clampPage(
      call.request.queryParams?.skip,
      call.request.queryParams?.limit,
    );
    const config: Config = ConfigController.getInstance().config;
    if (!config.teams.invites.enabled) {
      throw new ModuleError(errors.TEAM_INVITES_DISABLED);
    }
    const team = await Team.getInstance().findOne({ _id: teamId });
    if (!team) {
      throw new ModuleError(errors.TEAM_NOT_FOUND);
    }

    const can = await requireAuthorization(this.grpcSdk).can({
      subject: 'User:' + user._id,
      actions: ['invite'],
      resource: 'Team:' + teamId,
    });
    if (!can.allow) {
      throw new ModuleError(errors.TEAM_PERMISSION_DENIED);
    }

    const teamInvitesQuery = {
      tokenType: TokenType.TEAM_INVITE_TOKEN,
      'data.teamId': teamId,
    } as Query<Token>;

    const invites = await Token.getInstance().findMany(teamInvitesQuery, {
      skip,
      limit,
    });

    const count = await Token.getInstance().countDocuments(teamInvitesQuery);

    return {
      invites,
      count,
    };
  }

  async persistentInvite(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { user } = call.request.context;
    const { teamId, role, userData } = call.request.params;
    const config = ConfigController.getInstance().config;
    if (!config.teams.invites.enabled) {
      throw new ModuleError(errors.TEAM_INVITES_DISABLED);
    }
    const team = await Team.getInstance().findOne({ _id: teamId });
    if (!team) {
      throw new ModuleError(errors.TEAM_NOT_FOUND);
    }
    await assertTeamOwner(this.grpcSdk, 'User:' + user._id, teamId);
    assertTeamRole(role);
    assertInviteUserData(userData);
    const invitation = await this.createUserInvitation({
      teamId,
      role,
      inviter: user,
      userData,
    });
    return invitation.token;
  }

  async deletePersistentInvitation(
    call: ParsedRouterRequest,
  ): Promise<UnparsedRouterResponse> {
    const { user } = call.request.context;
    const { teamId, invitationToken } = call.request.params;
    const config: Config = ConfigController.getInstance().config;
    if (!config.teams.invites.enabled) {
      throw new ModuleError(errors.TEAM_INVITES_DISABLED);
    }
    const team = await Team.getInstance().findOne({ _id: teamId });
    if (!team) {
      throw new ModuleError(errors.TEAM_NOT_FOUND);
    }
    await assertTeamOwner(this.grpcSdk, 'User:' + user._id, teamId);
    if (!invitationToken) {
      throw new ModuleError(errors.TEAM_INVITE_NOT_FOUND);
    }
    const foundToken = await Token.getInstance().findOne(
      {
        token: invitationToken,
        'data.teamId': teamId,
      } as Query<Token>,
      { readPreference: 'primary' },
    );
    if (!foundToken) {
      throw new ModuleError(errors.TEAM_INVITE_NOT_FOUND);
    }
    await Token.getInstance().deleteOne({ _id: foundToken._id });
    return 'Invitation token deleted';
  }

  async modifyMembersRoles(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { user } = call.request.context;
    const { teamId, members, role } = call.request.params;
    const targetTeam = await Team.getInstance().findOne({ _id: teamId });
    if (!targetTeam) {
      throw new ModuleError(errors.TEAM_NOT_FOUND);
    }
    await AuthUtils.validateMembers(members);
    assertTeamRole(role);
    if (members.indexOf(user._id) !== -1) {
      throw new ModuleError(errors.TEAM_SELF_ROLE_CHANGE);
    }
    const allowed = await requireAuthorization(this.grpcSdk).can({
      subject: 'User:' + user._id,
      actions: ['edit'],
      resource: 'Team:' + teamId,
    });
    if (!allowed.allow) {
      throw new ModuleError(errors.TEAM_PERMISSION_DENIED);
    }
    await assertCanGrantOwnerRole(this.grpcSdk, 'User:' + user._id, teamId, role);

    // current relations are read before any change, so a denied request writes nothing
    const existing: { member: string; isOwner: boolean; relations: string[] }[] = [];
    for (const member of members) {
      const relation = await requireAuthorization(this.grpcSdk).findRelation({
        subject: 'User:' + member,
        resource: 'Team:' + teamId,
      });
      if (relation.relations.length === 0) {
        continue;
      }
      existing.push({
        member: String(member),
        isOwner: relation.relations.some(r => r.relation === 'owner'),
        relations: relation.relations.map(r => r.relation),
      });
    }
    // changing an existing owner requires the permission that removing one does
    if (existing.some(e => e.isOwner)) {
      const canDeleteOwners = await requireAuthorization(this.grpcSdk).can({
        subject: 'User:' + user._id,
        actions: ['deleteOwners'],
        resource: 'Team:' + teamId,
      });
      if (!canDeleteOwners.allow) {
        throw new ModuleError(errors.TEAM_PERMISSION_DENIED);
      }
    }

    try {
      // the new role is written before the old ones are removed, so a failure midway
      // never leaves a member without a role
      for (const { member, relations } of existing) {
        if (!relations.includes(role)) {
          await requireAuthorization(this.grpcSdk).createRelation({
            subject: 'User:' + member,
            resource: 'Team:' + teamId,
            relation: role,
          });
        }
        for (const relation of relations) {
          if (relation === role) continue;
          await requireAuthorization(this.grpcSdk).deleteRelation({
            subject: 'User:' + member,
            resource: 'Team:' + teamId,
            relation,
          });
        }
      }
    } finally {
      // roles are token claims: drop the cached ones (also after a partial failure)
      await invalidateTeamClaims(members.map(String));
    }
    return 'ok';
  }

  declareRoutes(routingManager: RoutingManager): void {
    const config: Config = ConfigController.getInstance().config;
    const authRouteMiddlewares = ['authMiddleware'];
    if (config.anonymousUsers) {
      authRouteMiddlewares.push('denyAnonymousMiddleware');
    }
    routingManager.route(
      {
        path: '/teams',
        description: `Creates a new team. If addCreatorToTeam is true, the current user will be added as an owner when providing a parent team.`,
        bodyParams: {
          name: ConduitString.Required,
          addCreatorToTeam: ConduitBoolean.Optional,
          parentTeam: ConduitString.Optional,
        },
        action: ConduitRouteActions.POST,
        middlewares: authRouteMiddlewares,
        errors: [
          errors.TEAM_PERMISSION_DENIED,
          errors.TEAM_EXISTS,
          errors.AUTHORIZATION_UNAVAILABLE,
          ...ANONYMOUS_DENIED_ERRORS,
          ...SESSION_AUTH_ERRORS,
        ],
      },
      new ConduitRouteReturnDefinition(Team.name),
      this.createTeam.bind(this),
    );
    routingManager.route(
      {
        path: '/teams',
        description: `Retrieves the current user's teams.`,
        queryParams: {
          skip: ConduitNumber.Optional,
          limit: ConduitNumber.Optional,
          search: ConduitString.Optional,
          sort: ConduitString.Optional,
          populate: [ConduitString.Optional],
        },
        action: ConduitRouteActions.GET,
        middlewares: ['authMiddleware'],
        errors: [errors.AUTHORIZATION_UNAVAILABLE, ...SESSION_AUTH_ERRORS],
      },
      new ConduitRouteReturnDefinition('GetUserTeams', {
        teams: [Team.name],
        count: ConduitNumber.Required,
      }),
      this.getUserTeams.bind(this),
    );
    routingManager.route(
      {
        path: '/teams/invites',
        description: `Gets pending team invites.`,
        action: ConduitRouteActions.GET,
        middlewares: authRouteMiddlewares,
        errors: [...ANONYMOUS_DENIED_ERRORS, ...SESSION_AUTH_ERRORS],
      },
      new ConduitRouteReturnDefinition('Invites', {
        invites: [
          {
            teamId: ConduitObjectId.Required,
            invitationToken: ConduitString.Required,
            role: ConduitString.Required,
          },
        ],
      }),
      this.getUserInvites.bind(this),
    );
    routingManager.route(
      {
        path: '/teams/:teamId/members',
        description: `Deletes the specified users from a team.`,
        urlParams: {
          teamId: ConduitObjectId.Required,
        },
        queryParams: {
          members: { type: [TYPE.ObjectId], required: true },
        },
        action: ConduitRouteActions.DELETE,
        middlewares: authRouteMiddlewares,
        errors: [
          errors.TEAM_NOT_FOUND,
          errors.USER_IDS_REQUIRED,
          errors.TEAM_SELF_REMOVAL,
          errors.USER_IDS_INVALID,
          errors.TEAM_PERMISSION_DENIED,
          errors.HOME_USER_REMOVAL,
          errors.TEAM_MEMBER_REMOVAL_DENIED,
          errors.AUTHORIZATION_UNAVAILABLE,
          ...ANONYMOUS_DENIED_ERRORS,
          ...SESSION_AUTH_ERRORS,
        ],
      },
      new ConduitRouteReturnDefinition('DeleteTeamMembersResponse', 'String'),
      this.removeTeamMembers.bind(this),
    );
    routingManager.route(
      {
        path: '/teams/:teamId',
        description: `Deletes a team.`,
        urlParams: {
          teamId: ConduitObjectId.Required,
        },
        action: ConduitRouteActions.DELETE,
        middlewares: authRouteMiddlewares,
        errors: [
          errors.SUDO_REQUIRED,
          errors.TEAM_NOT_FOUND,
          errors.TEAM_PERMISSION_DENIED,
          errors.REALM_TEAM_NOT_DELETABLE,
          errors.AUTHORIZATION_UNAVAILABLE,
          ...ANONYMOUS_DENIED_ERRORS,
          ...SESSION_AUTH_ERRORS,
        ],
      },
      new ConduitRouteReturnDefinition('DeleteTeam', 'String'),
      this.deleteTeam.bind(this),
    );
    routingManager.route(
      {
        path: '/teams/:teamId',
        description: `Updates a team. Currently only supports changing the team name.`,
        urlParams: {
          teamId: ConduitObjectId.Required,
        },
        bodyParams: {
          name: ConduitString.Required,
        },
        action: ConduitRouteActions.PATCH,
        middlewares: authRouteMiddlewares,
        errors: [
          errors.TEAM_NOT_FOUND,
          errors.TEAM_PERMISSION_DENIED,
          errors.AUTHORIZATION_UNAVAILABLE,
          ...ANONYMOUS_DENIED_ERRORS,
          ...SESSION_AUTH_ERRORS,
        ],
      },
      new ConduitRouteReturnDefinition(Team.name),
      this.updateTeam.bind(this),
    );
    routingManager.route(
      {
        path: '/teams/:teamId',
        description: `Gets a team.`,
        urlParams: {
          teamId: ConduitObjectId.Required,
        },
        queryParams: {
          populate: [ConduitString.Optional],
        },
        action: ConduitRouteActions.GET,
        middlewares: ['authMiddleware'],
        errors: [
          errors.TEAM_PERMISSION_DENIED,
          errors.AUTHORIZATION_UNAVAILABLE,
          ...SESSION_AUTH_ERRORS,
        ],
      },
      new ConduitRouteReturnDefinition('Team'),
      this.getTeam.bind(this),
    );
    routingManager.route(
      {
        path: '/teams/:teamId/members',
        description: `Retrieves members of a team`,
        urlParams: {
          teamId: ConduitObjectId.Required,
        },
        queryParams: {
          skip: ConduitNumber.Optional,
          limit: ConduitNumber.Optional,
          search: ConduitString.Optional,
          sort: ConduitString.Optional,
        },
        action: ConduitRouteActions.GET,
        middlewares: authRouteMiddlewares,
        errors: [
          errors.TEAM_PERMISSION_DENIED,
          errors.AUTHORIZATION_UNAVAILABLE,
          ...ANONYMOUS_DENIED_ERRORS,
          ...SESSION_AUTH_ERRORS,
        ],
      },
      new ConduitRouteReturnDefinition('GetTeamMembers', {
        members: [User.name],
        count: ConduitNumber.Required,
      }),
      this.getTeamMembers.bind(this),
    );
    routingManager.route(
      {
        path: '/teams/:teamId/teams',
        description: `Retrieves sub-teams of a team`,
        urlParams: {
          teamId: ConduitObjectId.Required,
        },
        queryParams: {
          skip: ConduitNumber.Optional,
          limit: ConduitNumber.Optional,
          search: ConduitString.Optional,
          sort: ConduitString.Optional,
        },
        action: ConduitRouteActions.GET,
        middlewares: authRouteMiddlewares,
        errors: [
          errors.TEAM_PERMISSION_DENIED,
          errors.AUTHORIZATION_UNAVAILABLE,
          ...ANONYMOUS_DENIED_ERRORS,
          ...SESSION_AUTH_ERRORS,
        ],
      },
      new ConduitRouteReturnDefinition('GetTeamTeams', {
        teams: [Team.name],
        count: ConduitNumber.Required,
      }),
      this.getSubTeams.bind(this),
    );
    routingManager.route(
      {
        path: '/teams/:teamId/invites',
        description: `Retrieves pending invites for the team`,
        urlParams: {
          teamId: ConduitObjectId.Required,
        },
        queryParams: {
          skip: ConduitNumber.Optional,
          limit: ConduitNumber.Optional,
        },
        action: ConduitRouteActions.GET,
        middlewares: authRouteMiddlewares,
        errors: [
          errors.TEAM_INVITES_DISABLED,
          errors.TEAM_NOT_FOUND,
          errors.TEAM_PERMISSION_DENIED,
          errors.AUTHORIZATION_UNAVAILABLE,
          ...ANONYMOUS_DENIED_ERRORS,
          ...SESSION_AUTH_ERRORS,
        ],
      },
      new ConduitRouteReturnDefinition('GetTeamInvites', {
        invites: [Token.name],
        count: ConduitNumber.Required,
      }),
      this.getTeamInvites.bind(this),
    );
    routingManager.route(
      {
        path: '/teams/:teamId/members',
        action: ConduitRouteActions.PATCH,
        urlParams: {
          teamId: ConduitObjectId.Required,
        },
        bodyParams: {
          members: {
            type: [TYPE.ObjectId],
            required: true,
          },
          role: { type: TYPE.String, required: true },
        },
        middlewares: authRouteMiddlewares,
        name: 'ModifyMembersRoles',
        description: 'Modifies the roles of members in a team',
        errors: [
          errors.TEAM_NOT_FOUND,
          errors.TEAM_SELF_ROLE_CHANGE,
          errors.USER_IDS_REQUIRED,
          errors.USER_IDS_INVALID,
          errors.TEAM_PERMISSION_DENIED,
          errors.AUTHORIZATION_UNAVAILABLE,
          ...ANONYMOUS_DENIED_ERRORS,
          ...SESSION_AUTH_ERRORS,
        ],
      },
      new ConduitRouteReturnDefinition('ModifyMembersRoles', 'String'),
      this.modifyMembersRoles.bind(this),
    );
    routingManager.route(
      {
        path: '/teams/invite/accept',
        description: `Accepts an invite from another user.`,
        queryParams: {
          invitationToken: ConduitString.Required,
        },
        action: ConduitRouteActions.GET,
        middlewares: authRouteMiddlewares,
        errors: [
          errors.TEAM_INVITE_NOT_FOUND,
          errors.TEAM_INVITE_EMAIL_MISMATCH,
          errors.TEAM_NOT_FOUND,
          errors.USER_NOT_FOUND,
          errors.GUESTS_NOT_ALLOWED,
          errors.LINK_CONFLICT,
          errors.AUTHORIZATION_UNAVAILABLE,
          ...ANONYMOUS_DENIED_ERRORS,
          ...SESSION_AUTH_ERRORS,
        ],
      },
      new ConduitRouteReturnDefinition('InviteAccepted', 'String'),
      this.acceptInvite.bind(this),
    );
    routingManager.route(
      {
        path: '/teams/invite/user/data',
        description: `Returns user data of an invitation token.`,
        queryParams: {
          invitationToken: ConduitString.Required,
        },
        action: ConduitRouteActions.GET,
        rateLimit: OAUTH_CALLBACK,
        errors: [errors.TEAM_INVITE_NOT_FOUND],
      },
      new ConduitRouteReturnDefinition('GetInvitationTokenUserData', {
        email: ConduitString.Required,
        userData: ConduitJson.Optional,
      }),
      this.getInvitationTokenUserData.bind(this),
    );
    routingManager.route(
      {
        path: '/teams/:teamId/invite',
        description: `Creates a new invite to add a user to a team.`,
        urlParams: {
          teamId: ConduitObjectId.Required,
        },
        bodyParams: {
          role: ConduitString.Required,
          email: ConduitString.Required,
          redirectUri: ConduitString.Optional,
          userData: ConduitJson.Optional,
        },
        action: ConduitRouteActions.POST,
        middlewares: authRouteMiddlewares,
        errors: [
          errors.TEAM_INVITES_DISABLED,
          errors.TEAM_NOT_FOUND,
          errors.USER_NOT_FOUND,
          errors.TEAM_PERMISSION_DENIED,
          errors.USER_DATA_INVALID,
          errors.EMAIL_NOT_ALLOWED,
          errors.GUESTS_NOT_ALLOWED,
          errors.REDIRECT_URI_NOT_ALLOWED,
          errors.AUTHORIZATION_UNAVAILABLE,
          ...ANONYMOUS_DENIED_ERRORS,
          ...SESSION_AUTH_ERRORS,
        ],
      },
      new ConduitRouteReturnDefinition('InvitationToken', 'String'),
      this.userInvite.bind(this),
    );
    routingManager.route(
      {
        path: '/teams/:teamId/invite',
        description: `Deletes an invite previously sent.`,
        urlParams: {
          teamId: ConduitObjectId.Required,
        },
        queryParams: {
          email: ConduitString.Required,
        },
        action: ConduitRouteActions.DELETE,
        middlewares: authRouteMiddlewares,
        errors: [
          errors.TEAM_INVITES_DISABLED,
          errors.TEAM_NOT_FOUND,
          errors.TEAM_PERMISSION_DENIED,
          errors.AUTHORIZATION_UNAVAILABLE,
          ...ANONYMOUS_DENIED_ERRORS,
          ...SESSION_AUTH_ERRORS,
        ],
      },
      new ConduitRouteReturnDefinition('DeleteInvitation', 'String'),
      this.deleteInvitation.bind(this),
    );
    routingManager.route(
      {
        path: '/teams/:teamId/invite/persistent',
        description: `Creates a persistent invitation token to add multiple users to a team.`,
        urlParams: {
          teamId: ConduitObjectId.Required,
        },
        bodyParams: {
          role: ConduitString.Required,
          userData: ConduitJson.Optional,
        },
        action: ConduitRouteActions.POST,
        middlewares: authRouteMiddlewares,
        errors: [
          errors.TEAM_INVITES_DISABLED,
          errors.TEAM_NOT_FOUND,
          errors.TEAM_PERMISSION_DENIED,
          errors.USER_DATA_INVALID,
          errors.AUTHORIZATION_UNAVAILABLE,
          ...ANONYMOUS_DENIED_ERRORS,
          ...SESSION_AUTH_ERRORS,
        ],
      },
      new ConduitRouteReturnDefinition('PersistentInvitationToken', 'String'),
      this.persistentInvite.bind(this),
    );
    routingManager.route(
      {
        path: '/teams/:teamId/invite/persistent',
        description: `Deletes a persistent invitation token of a team.`,
        urlParams: {
          teamId: ConduitObjectId.Required,
        },
        queryParams: {
          invitationToken: ConduitString.Required,
        },
        action: ConduitRouteActions.DELETE,
        middlewares: authRouteMiddlewares,
        errors: [
          errors.TEAM_INVITES_DISABLED,
          errors.TEAM_NOT_FOUND,
          errors.TEAM_PERMISSION_DENIED,
          errors.TEAM_INVITE_NOT_FOUND,
          errors.AUTHORIZATION_UNAVAILABLE,
          ...ANONYMOUS_DENIED_ERRORS,
          ...SESSION_AUTH_ERRORS,
        ],
      },
      new ConduitRouteReturnDefinition('DeletePersistentInvitationToken', 'String'),
      this.deletePersistentInvitation.bind(this),
    );
    if (config.teams.allowAddWithoutInvite) {
      routingManager.route(
        {
          path: '/teams/:teamId/add',
          description: `Adds an existing user to a team without an invite.`,
          urlParams: {
            teamId: ConduitObjectId.Required,
          },
          bodyParams: {
            role: ConduitString.Optional,
            userId: ConduitObjectId.Required,
          },
          action: ConduitRouteActions.POST,
          middlewares: authRouteMiddlewares,
          errors: [
            errors.TEAM_ADD_WITHOUT_INVITE_DENIED,
            errors.USER_NOT_FOUND,
            errors.GUESTS_NOT_ALLOWED,
            errors.LINK_CONFLICT,
            errors.AUTHORIZATION_UNAVAILABLE,
            ...ANONYMOUS_DENIED_ERRORS,
            ...SESSION_AUTH_ERRORS,
          ],
        },
        new ConduitRouteReturnDefinition('AddUserToTeam', 'String'),
        this.addUserToTeamRequest.bind(this),
      );
    }
  }

  async validate() {
    const config: Config = ConfigController.getInstance().config;
    if (config.teams.enabled && this.grpcSdk.isAvailable('authorization')) {
      await requireAuthorization(this.grpcSdk).defineResource(TeamAuthz);
      if (this.initialized) return true;

      if (config.teams.enableDefaultTeam) {
        const existingTeam = await Team.getInstance().findOne({ isDefault: true });
        if (!existingTeam) {
          await Team.getInstance().create({
            name: 'Default Team',
            isDefault: true,
          });
        }
      }
      if (config.teams.invites.enabled && config.teams.invites.sendEmail) {
        if (!config.teams.invites.sendEmail || !this.grpcSdk.isAvailable('email')) {
          ConduitGrpcSdk.Logger.warn(
            'Team invites are enabled, but email sending is disabled. No invites will be sent.',
          );
        }
        if (config.teams.invites.sendEmail) {
          this._teamInviteEmailDispose?.();
          this._teamInviteEmailDispose = this.grpcSdk.oncePeerUp('email', async () => {
            this._teamInviteEmailDispose = null;
            await this.grpcSdk.emailProvider!.registerTemplate(TeamInviteTemplate);
          });
        }
      }
      ConduitGrpcSdk.Logger.log('Teams are available');
      return (this.initialized = true);
    }
    return (this.initialized = false);
  }
}

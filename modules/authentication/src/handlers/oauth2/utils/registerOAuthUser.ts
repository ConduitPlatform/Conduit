import { ConduitGrpcSdk, Indexable } from '@conduitplatform/grpc-sdk';
import { ConfigController, ModuleError } from '@conduitplatform/module-tools';
import { isNil } from 'lodash-es';
import { User } from '../../../models/index.js';
import { errors } from '../../../errors.js';
import { assertEmailAllowed } from '../../../utils/emailRestrictions.js';
import {
  assertAnonymousUserInRealm,
  grantHomeMembershipForRegistration,
  homeRealmFields,
  isInviteRequired,
  realmIdOf,
  resolveInvitationRealm,
  rollbackUserOnFailure,
} from '../../realmRequest.js';
import {
  assertRealmPrincipalFree,
  IdentifierQuery,
  identifierQuery,
  RealmContext,
} from '../../../utils/realm.js';
import { TeamsHandler } from '../../team.js';
import { assertOAuthRegistrationAllowed, OAuthMode } from './oauthMode.js';

export type OAuthRegistration = {
  mode: OAuthMode;
  invitationToken?: string;
  /** The anonymous user the flow started from, already loaded by the caller. */
  anonymousUser?: User | null;
  realmCtx: RealmContext | null;
  /** The identity's email, when the provider gave one. */
  email?: string;
  /** Fields the strategy stores on the new user (the provider payload). */
  userFields: Indexable;
  isVerified: boolean;
  /** Identifiers other than the email that must be free at the realm. */
  extraIdentifiers?: IdentifierQuery[];
};

/**
 * Registers a user that signed in through an identity provider for the first time:
 * registration rules (mode, email restrictions, realm principal uniqueness, anonymous
 * upgrade, invitations, home membership, default team). Shared by the built-in OAuth2
 * providers and the connection login.
 */
export async function registerOAuthUser(
  grpcSdk: ConduitGrpcSdk,
  params: OAuthRegistration,
): Promise<User> {
  const { mode, invitationToken, anonymousUser, realmCtx, email, userFields } = params;
  assertOAuthRegistrationAllowed(mode, invitationToken);
  if (email) {
    assertEmailAllowed(email);
  }
  if (realmCtx) {
    // a linked guest of the realm holding the email or the provider id is a principal
    // there too, even when direct sign-in is off. Only identifiers the identity carries.
    const identifiers: IdentifierQuery[] = [];
    if (email) identifiers.push(identifierQuery('email', email));
    identifiers.push(...(params.extraIdentifiers ?? []));
    await assertRealmPrincipalFree(realmIdOf(realmCtx), identifiers, {
      conflict: 'USER_EXISTS',
    });
  }
  if (anonymousUser) {
    assertAnonymousUserInRealm(anonymousUser, realmCtx);
    return (await User.getInstance().findByIdAndUpdate(anonymousUser._id, {
      email,
      ...userFields,
      isVerified: params.isVerified,
      isAnonymous: false,
    })) as User;
  }
  const teams = ConfigController.getInstance().config.teams;
  if (
    isInviteRequired(realmCtx?.effective.registration, teams) &&
    isNil(invitationToken)
  ) {
    throw new ModuleError(errors.INVITATION_REQUIRED);
  }
  if ((teams.enabled || realmCtx) && invitationToken) {
    const valid = await TeamsHandler.getInstance().inviteValidation(
      invitationToken,
      email,
    );
    if (!valid) {
      throw new ModuleError(errors.INVALID_INVITATION);
    }
    // an invitation into a realm must agree with the realm being registered at
    await resolveInvitationRealm(realmCtx, invitationToken);
  }
  const user = await User.getInstance().create({
    email,
    ...userFields,
    isVerified: params.isVerified,
    ...homeRealmFields(realmCtx),
  });
  if (realmCtx) {
    // an invitation into the realm creates the team relation itself, otherwise the
    // user becomes a plain member of the realm team
    await rollbackUserOnFailure(grpcSdk, user, () =>
      grantHomeMembershipForRegistration(grpcSdk, user, realmCtx, invitationToken),
    );
  }
  if (invitationToken) {
    await TeamsHandler.getInstance()
      .addUserToTeam(user, invitationToken)
      .catch(err => {
        ConduitGrpcSdk.Logger.error(err);
      });
  } else if (!realmCtx) {
    await TeamsHandler.getInstance()
      .addUserToDefault(user)
      .catch(err => {
        ConduitGrpcSdk.Logger.error(err);
      });
  }
  return user;
}

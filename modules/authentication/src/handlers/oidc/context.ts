import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';
import { OAuthClient, RealmMembership, User } from '../../models/index.js';
import { findOAuthClientByClientId } from '../../admin/oauthClients.js';
import { getRealmSlugById } from '../../utils/realm.js';
import { evaluateEligibility, type Eligibility } from './eligibility.logic.js';
import { resolveIssuerContext, type IssuerContext } from './issuer.js';

export function issuerRealmId(ctx: IssuerContext): string | null {
  return ctx.realm ? String(ctx.realm.team._id) : null;
}

/** Realm slug of an issuer, null for the global one. */
export function issuerRealmSlug(ctx: IssuerContext): string | null {
  return ctx.realm?.team.realm?.slug ?? null;
}

/** The issuer a stored request, code or grant belongs to (it must still be enabled). */
export async function issuerOfRealm(realm: string | null | undefined) {
  if (!realm) return resolveIssuerContext(null);
  const slug = await getRealmSlugById(String(realm));
  if (!slug) throw new ModuleError(errors.OAUTH_SERVER_NOT_ENABLED);
  return resolveIssuerContext(slug);
}

/** The client of this issuer, or null (unknown, other issuer). Selects the secret hash. */
export async function findIssuerClient(
  ctx: IssuerContext,
  clientId: string,
): Promise<OAuthClient | null> {
  const client = await findOAuthClientByClientId(clientId);
  if (!client) return null;
  const realm = client.realm ? String(client.realm) : null;
  return realm === issuerRealmId(ctx) ? client : null;
}

export async function findUser(userId: string): Promise<User | null> {
  return User.getInstance().findOne({ _id: userId }, { readPreference: 'primary' });
}

/** Whether the user may hold tokens of the issuer right now (membership, policies). */
export async function eligibilityOf(
  ctx: IssuerContext,
  user: User,
  twoFaPassed = true,
): Promise<Eligibility> {
  const realm = issuerRealmId(ctx);
  const home = user.homeRealm ? String(user.homeRealm) : null;
  let hasGuestMembership = false;
  if (realm && home !== realm) {
    hasGuestMembership = !!(await RealmMembership.getInstance().findOne({
      user: String(user._id),
      realm,
      membershipType: 'guest',
    }));
  }
  const policies = ctx.realm?.effective.policies;
  return evaluateEligibility({
    issuerRealm: realm,
    allowGuests: ctx.settings.allowGuests,
    user,
    hasGuestMembership,
    policies: policies
      ? {
          requireTwoFa: policies.requireTwoFa,
          requireVerifiedEmail: policies.requireVerifiedEmail,
        }
      : null,
    twoFaPassed,
  });
}

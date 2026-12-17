import { ModuleError, ConfigController } from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';
import { resolveRealm, type RealmContext } from '../../utils/realm.js';
import {
  oauthServerSettingsOf,
  type OAuthServerSettings,
} from '../../utils/oauthServer.logic.js';
import {
  createOidcSigner,
  verifyJwtWithSigning,
  type OidcSigner,
  type OidcVerifyOptions,
} from './issuer.logic.js';

export type IssuerContext = {
  issuer: string;
  /** null for the global issuer */
  realm: RealmContext | null;
  settings: OAuthServerSettings;
};

/**
 * The issuer a request addresses: the global one (`realmSlug` null) or the realm's.
 * Throws OAUTH_SERVER_NOT_ENABLED (404) when the server is off, REALM_NOT_FOUND for an
 * unknown or inactive realm. Realms switched off later answer like a disabled server.
 */
export async function resolveIssuerContext(
  realmSlug: string | null | undefined,
): Promise<IssuerContext> {
  if (realmSlug === null || realmSlug === undefined || realmSlug === '') {
    const settings = oauthServerSettingsOf(
      ConfigController.getInstance().config?.oauthServer,
    );
    if (!settings.enabled || settings.issuer === '') {
      throw new ModuleError(errors.OAUTH_SERVER_NOT_ENABLED);
    }
    return { issuer: settings.issuer, realm: null, settings };
  }
  let realm: RealmContext | null;
  try {
    realm = await resolveRealm(realmSlug);
  } catch (e) {
    if (
      e instanceof ModuleError &&
      e.conduitCode === errors.REALMS_DISABLED.conduitCode
    ) {
      throw new ModuleError(errors.OAUTH_SERVER_NOT_ENABLED);
    }
    throw e;
  }
  const settings = realm?.effective.oauthServer;
  if (!realm || !settings?.enabled || settings.issuer === '') {
    throw new ModuleError(errors.OAUTH_SERVER_NOT_ENABLED);
  }
  return { issuer: settings.issuer, realm, settings };
}

function currentSigning() {
  return ConfigController.getInstance().config?.oauthServer?.signing;
}

/** The signer of the current OIDC key (shared by the global issuer and every realm). */
export function getOidcSigner(): OidcSigner {
  const signer = createOidcSigner(currentSigning());
  if (!signer) throw new ModuleError(errors.OIDC_SIGNING_KEYS_UNAVAILABLE);
  return signer;
}

/** Verifies a token signed by this server; see verifyJwtWithSigning. */
export function verifyOidcJwt(token: string, options: OidcVerifyOptions) {
  return verifyJwtWithSigning(token, currentSigning(), options);
}

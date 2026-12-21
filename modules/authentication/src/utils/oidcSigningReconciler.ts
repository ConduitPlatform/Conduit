import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import type { PersistedConfigRead } from './jwtSecret.js';
import { ensureOidcSigning } from './oidcSigningKeys.logic.js';
import { isSigningEmpty, type SigningConfig } from './signingKeys.logic.js';

export const OIDC_SIGNING_KEYS_LOCK = 'authentication:oidcSigningKeys';

export type OidcSigningConfig = {
  oauthServer: { signing?: Partial<SigningConfig> | null };
};

export interface OidcSigningReconcilerDeps<T extends OidcSigningConfig> {
  configInitialized: boolean;
  /** the global server is enabled, or any realm enables its OAuth server */
  keysRequired: () => Promise<boolean>;
  readPersisted: () => Promise<PersistedConfigRead<T>>;
  syncConfig: (config: T) => void;
  persistOverride: (config: T) => Promise<void>;
  withLock: (resource: string, ttl: number, fn: () => Promise<void>) => Promise<void>;
  /** runtime path only: tell the other replicas about a freshly minted keyset */
  publish?: (configJson: string) => void;
}

function persistedSigning<T extends OidcSigningConfig>(
  read: PersistedConfigRead<T>,
): Partial<SigningConfig> | null {
  if (!read.ok) return null;
  return read.config?.oauthServer?.signing ?? null;
}

function throwUnavailable(): never {
  throw new ModuleError(errors.OIDC_SIGNING_KEYS_UNAVAILABLE);
}

/**
 * Replicas must agree on ONE OIDC keypair, the same adopt / mint-under-lock / verify
 * pattern as the access token keys. Startup (`runtime: false`) keeps an applied block after
 * the config was initialized; the runtime path (a realm enabling its OAuth server) always
 * checks the persisted block and publishes a freshly minted one. A failed read never
 * persists.
 */
export async function reconcileOidcSigningKeys<T extends OidcSigningConfig>(
  config: T,
  deps: OidcSigningReconcilerDeps<T>,
  runtime = false,
): Promise<void> {
  if (!(await deps.keysRequired())) return;
  if (!runtime && deps.configInitialized && !isSigningEmpty(config.oauthServer.signing)) {
    return;
  }

  const persisted = await deps.readPersisted();
  if (!persisted.ok) {
    if (isSigningEmpty(config.oauthServer.signing)) throwUnavailable();
    return;
  }

  const adopt = (signing: Partial<SigningConfig>) => {
    config.oauthServer.signing = { ...signing };
    deps.syncConfig(config);
  };

  const existing = persistedSigning(persisted);
  if (!isSigningEmpty(existing)) {
    if (isSigningEmpty(config.oauthServer.signing)) adopt(existing!);
    return;
  }

  await deps.withLock(OIDC_SIGNING_KEYS_LOCK, 10_000, async () => {
    const again = await deps.readPersisted();
    if (!again.ok) throwUnavailable();
    const peer = persistedSigning(again);
    if (!isSigningEmpty(peer)) {
      adopt(peer!);
      return;
    }

    const candidate = {
      ...config,
      oauthServer: {
        ...config.oauthServer,
        signing: ensureOidcSigning(config.oauthServer.signing),
      },
    };
    await deps.persistOverride(candidate);

    const after = await deps.readPersisted();
    const verified = persistedSigning(after);
    if (!after.ok || isSigningEmpty(verified)) throwUnavailable();
    adopt(verified!);
    deps.publish?.(JSON.stringify(config));
  });
}

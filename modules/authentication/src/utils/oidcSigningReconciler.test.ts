import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  reconcileOidcSigningKeys,
  type OidcSigningConfig,
} from './oidcSigningReconciler.js';
import { emptySigning, isSigningEmpty } from './signingKeys.logic.js';

function config(signing = emptySigning()): OidcSigningConfig {
  return { oauthServer: { signing } };
}

function serializeLock() {
  let queue = Promise.resolve();
  return async (_r: string, _t: number, fn: () => Promise<void>) => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => undefined);
    await next;
  };
}

function deps(
  persist: { current: OidcSigningConfig | null },
  extra: Partial<Parameters<typeof reconcileOidcSigningKeys>[1]> = {},
) {
  return {
    configInitialized: false,
    keysRequired: async () => true,
    readPersisted: async () => ({ ok: true as const, config: persist.current }),
    syncConfig: () => {},
    persistOverride: async (next: OidcSigningConfig) => {
      persist.current = JSON.parse(JSON.stringify(next));
    },
    withLock: serializeLock(),
    ...extra,
  };
}

describe('reconcileOidcSigningKeys', () => {
  it('does nothing while neither the global server nor a realm needs keys', async () => {
    const persist = { current: null as OidcSigningConfig | null };
    const local = config();
    await reconcileOidcSigningKeys(
      local,
      deps(persist, { keysRequired: async () => false }),
    );
    assert.equal(isSigningEmpty(local.oauthServer.signing), true);
    assert.equal(persist.current, null);
  });

  it('mints once under the lock and verifies after persisting', async () => {
    const persist = { current: null as OidcSigningConfig | null };
    const local = config();
    await reconcileOidcSigningKeys(local, deps(persist));
    assert.equal(isSigningEmpty(local.oauthServer.signing), false);
    assert.equal(
      local.oauthServer.signing?.kid,
      persist.current?.oauthServer.signing?.kid,
    );
  });

  it('two replicas converge on one keypair', async () => {
    const persist = { current: null as OidcSigningConfig | null };
    const lock = serializeLock();
    const a = config();
    const b = config();
    await Promise.all([
      reconcileOidcSigningKeys(a, deps(persist, { withLock: lock })),
      reconcileOidcSigningKeys(b, deps(persist, { withLock: lock })),
    ]);
    assert.equal(a.oauthServer.signing?.kid, b.oauthServer.signing?.kid);
  });

  it('adopts a persisted keypair without minting', async () => {
    const first = config();
    await reconcileOidcSigningKeys(first, deps({ current: null }));
    const persist = { current: JSON.parse(JSON.stringify(first)) as OidcSigningConfig };
    const local = config();
    let persisted = 0;
    await reconcileOidcSigningKeys(
      local,
      deps(persist, { persistOverride: async () => void (persisted += 1) }),
    );
    assert.equal(persisted, 0);
    assert.equal(local.oauthServer.signing?.kid, first.oauthServer.signing?.kid);
  });

  it('never persists after a failed read', async () => {
    let persisted = 0;
    await assert.rejects(
      reconcileOidcSigningKeys(config(), {
        ...deps({ current: null }),
        readPersisted: async () => ({ ok: false }),
        persistOverride: async () => void (persisted += 1),
      }),
      e => (e as any).conduitCode === 'OIDC_SIGNING_KEYS_UNAVAILABLE',
    );
    assert.equal(persisted, 0);
  });

  it('the runtime path publishes a freshly minted keyset', async () => {
    const persist = { current: null as OidcSigningConfig | null };
    const published: string[] = [];
    await reconcileOidcSigningKeys(
      config(),
      deps(persist, {
        configInitialized: true,
        publish: json => void published.push(json),
      }),
      true,
    );
    assert.equal(published.length, 1);
    assert.ok(JSON.parse(published[0]).oauthServer.signing.kid);
  });
});

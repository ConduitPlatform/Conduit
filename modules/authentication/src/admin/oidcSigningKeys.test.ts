import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { status } from '@grpc/grpc-js';
import { getConduitCode } from '@conduitplatform/grpc-sdk';
import { OidcSigningKeysAdmin } from './oidcSigningKeys.js';
import { OIDC_SIGNING_KEYS_LOCK } from '../utils/oidcSigningReconciler.js';
import { ensureOidcSigning } from '../utils/oidcSigningKeys.logic.js';
import { emptySigning } from '../utils/signingKeys.logic.js';

function setup(opts: { empty?: boolean; persistedNull?: boolean } = {}) {
  const signing = opts.empty ? emptySigning() : ensureOidcSigning(emptySigning());
  const config: any = { oauthServer: { signing } };
  const calls = { persist: 0, sync: 0, publish: [] as string[], locks: [] as string[] };
  let now = 1_000_000;
  const admin = new OidcSigningKeysAdmin({
    getConfig: () => config,
    readPersisted: async () => (opts.persistedNull ? null : { ...config }),
    persist: async next => {
      calls.persist += 1;
      config.oauthServer = next.oauthServer;
    },
    syncConfig: () => void (calls.sync += 1),
    publish: json => void calls.publish.push(json),
    withLock: async (resource, _ttl, fn) => {
      calls.locks.push(resource);
      return fn();
    },
    now: () => now,
  });
  const call = (force?: boolean) =>
    ({ request: { params: force ? { force } : {} } }) as any;
  return { admin, calls, signing, call, advance: (ms: number) => (now += ms) };
}

describe('OidcSigningKeysAdmin.rotate', () => {
  it('rotates under the lock and publishes the full config', async () => {
    const t = setup();
    const res: any = await t.admin.rotate(t.call());
    assert.equal(res.previousKid, t.signing.kid);
    assert.deepEqual(t.calls.locks, [OIDC_SIGNING_KEYS_LOCK]);
    assert.equal(t.calls.persist, 1);
    assert.equal(t.calls.sync, 1);
    const published = JSON.parse(t.calls.publish[0]);
    assert.equal(published.oauthServer.signing.kid, res.kid);
    assert.equal(published.oauthServer.signing.previousRetiredAt, 1_000_000 + 4_200_000);
  });

  it('refuses a second rotation while the previous key is active, unless forced', async () => {
    const t = setup();
    await t.admin.rotate(t.call());
    await assert.rejects(
      t.admin.rotate(t.call()),
      e =>
        (e as any).code === status.FAILED_PRECONDITION &&
        getConduitCode(e) === 'PREVIOUS_SIGNING_KEY_ACTIVE',
    );
    await t.admin.rotate(t.call(true));
    assert.equal(t.calls.persist, 2);
  });

  it('allows rotation once the overlap has passed', async () => {
    const t = setup();
    await t.admin.rotate(t.call());
    t.advance(4_200_001);
    await t.admin.rotate(t.call());
    assert.equal(t.calls.persist, 2);
  });

  it('refuses when the keyset does not exist yet', async () => {
    const t = setup({ empty: true });
    await assert.rejects(
      t.admin.rotate(t.call()),
      e => getConduitCode(e) === 'OAUTH_SERVER_NOT_APPLICABLE',
    );
  });

  it('refuses when the persisted config cannot be read', async () => {
    const t = setup({ persistedNull: true });
    await assert.rejects(
      t.admin.rotate(t.call()),
      e => (e as any).code === status.UNAVAILABLE,
    );
    assert.equal(t.calls.persist, 0);
  });
});

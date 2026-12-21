import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getConduitCode } from '@conduitplatform/grpc-sdk';
import {
  buildRealmSettingsWrite,
  resolveSlugChange,
  sanitizeRealmInput,
} from '../admin/realm.logic.js';
import {
  canonicalHostUrl,
  defaultOAuthServerSettings,
  globalIssuer,
  isLoopbackHostUrl,
  isOauthServerSlugLocked,
  oauthServerDisabledBy,
  loginUrlError,
  oauthServerSettingsOf,
  pickOAuthServerPatch,
  prepareOAuthServerConfigUpdate,
  realmIssuer,
  resolveRealmOAuthServer,
} from './oauthServer.logic.js';
import { assertValidSlug, defaultRealmSettings } from './realm.logic.js';
import {
  buildImportedSettings,
  exportRealmSettings,
  parseImportedRealm,
} from './realmExport.logic.js';

const HOST = 'https://api.example.com/';

describe('issuer helpers', () => {
  it('canonicalizes the host url', () => {
    assert.equal(canonicalHostUrl('https://a.io//'), 'https://a.io');
    assert.equal(canonicalHostUrl(undefined), '');
    assert.equal(globalIssuer(HOST), 'https://api.example.com/hook/authentication/oidc');
    assert.equal(
      realmIssuer(HOST, 'acme'),
      'https://api.example.com/hook/authentication/oidc/acme',
    );
  });

  it('accepts https and loopback http login urls only', () => {
    assert.equal(loginUrlError('https://login.example.com/x'), null);
    assert.equal(loginUrlError('http://localhost:3000/login'), null);
    assert.equal(loginUrlError('http://127.0.0.1/login'), null);
    assert.ok(loginUrlError('http://login.example.com'));
    assert.ok(loginUrlError('ftp://x.com'));
    assert.ok(loginUrlError('not a url'));
    assert.ok(loginUrlError('https://x.com/#frag'));
  });
});

describe('oauthServer patch validation', () => {
  const realm = { realm: true };
  it('whitelists fields and never lets issuer or signing through', () => {
    const { patch, error } = pickOAuthServerPatch(
      {
        enabled: true,
        issuer: 'https://evil',
        signing: { kid: 'x' },
        loginUrl: 'https://l.io',
      },
      realm,
    );
    assert.equal(error, null);
    assert.deepEqual(patch, { enabled: true, loginUrl: 'https://l.io' });
  });

  it('rejects bad values', () => {
    for (const bad of [
      { enabled: 'yes' },
      { consentMode: 'sometimes' },
      { allowedScopes: ['openid', 'admin'] },
      { allowedScopes: 'openid' },
      { accessTokenLifetime: 59 },
      { accessTokenLifetime: 3601 },
      { accessTokenLifetime: 120.5 },
      { refreshTokenLifetime: 0 },
      { offlineAccess: 1 },
      { loginUrl: 'http://example.com' },
      { allowGuests: 'x' },
    ]) {
      assert.ok(pickOAuthServerPatch(bad, realm).error, JSON.stringify(bad));
    }
    assert.ok(pickOAuthServerPatch('x', realm).error);
  });

  it('rateLimits is global only', () => {
    const limits = { token: { maxRequests: 5 } };
    assert.ok(pickOAuthServerPatch({ rateLimits: limits }, realm).error);
    assert.equal(
      pickOAuthServerPatch({ rateLimits: limits }, { realm: false }).error,
      null,
    );
  });

  it('allowGuests is realm only', () => {
    assert.ok(pickOAuthServerPatch({ allowGuests: true }, { realm: false }).error);
    assert.equal(pickOAuthServerPatch({ allowGuests: true }, realm).error, null);
  });

  it('normalizes stored settings (defaults, SQL empty array)', () => {
    assert.deepEqual(oauthServerSettingsOf(undefined), defaultOAuthServerSettings());
    const s = oauthServerSettingsOf({
      enabled: true,
      allowedScopes: [''],
      consentMode: 'x',
    });
    assert.deepEqual(s.allowedScopes, []);
    assert.equal(s.consentMode, 'once');
    assert.equal(s.accessTokenLifetime, 600);
  });
});

describe('global config update', () => {
  it('requires a loginUrl to enable', () => {
    const r = prepareOAuthServerConfigUpdate(
      {},
      { oauthServer: { enabled: true } },
      HOST,
    );
    assert.match(r.error ?? '', /loginUrl/);
  });

  it('freezes the issuer on first enable and leaves key minting to the reconciler', () => {
    const r = prepareOAuthServerConfigUpdate(
      { oauthServer: {} },
      { oauthServer: { enabled: true, loginUrl: 'https://l.io' } },
      HOST,
    );
    assert.equal(r.error, null);
    const next = r.incoming!.oauthServer as any;
    assert.equal(next.issuer, 'https://api.example.com/hook/authentication/oidc');
    assert.equal('signing' in next, false);
  });

  it('never changes the issuer or the keys afterwards, whatever the patch says', () => {
    const current = {
      oauthServer: {
        enabled: true,
        issuer: 'https://old/hook/authentication/oidc',
        loginUrl: 'https://l.io',
        signing: { kid: 'k', publicKey: 'p', privateKey: 'x' },
      },
    };
    const r = prepareOAuthServerConfigUpdate(
      current,
      {
        oauthServer: {
          issuer: 'https://new',
          signing: { kid: 'evil', privateKey: 'evil' },
          consentMode: 'always',
        },
      },
      'https://other.example.com',
    );
    assert.equal(r.error, null);
    assert.deepEqual(r.incoming!.oauthServer, { consentMode: 'always' });
  });

  it('refuses to enable without a router hostUrl', () => {
    const r = prepareOAuthServerConfigUpdate(
      {},
      { oauthServer: { enabled: true, loginUrl: 'https://l.io' } },
      '',
    );
    assert.match(r.error ?? '', /hostUrl/);
  });

  it('passes updates without oauthServer through untouched', () => {
    const incoming = { active: true };
    assert.equal(prepareOAuthServerConfigUpdate({}, incoming, HOST).incoming, incoming);
  });
});

describe('realm oauthServer', () => {
  const base = defaultRealmSettings();

  it('freezes the issuer from the slug on first enable and keeps it', () => {
    const on = resolveRealmOAuthServer({
      stored: base.oauthServer,
      patch: { enabled: true, loginUrl: 'https://l.io' },
      slug: 'acme',
      hostUrl: HOST,
    });
    assert.equal(on.error, null);
    assert.equal(
      on.settings.issuer,
      'https://api.example.com/hook/authentication/oidc/acme',
    );
    const again = resolveRealmOAuthServer({
      stored: on.settings,
      patch: { enabled: false },
      slug: 'renamed',
      hostUrl: 'https://other',
    });
    assert.equal(again.settings.issuer, on.settings.issuer);
    const back = resolveRealmOAuthServer({
      stored: again.settings,
      patch: { enabled: true },
      slug: 'renamed',
      hostUrl: 'https://other',
    });
    assert.equal(back.settings.issuer, on.settings.issuer);
  });

  it('refuses to enable without loginUrl', () => {
    const r = resolveRealmOAuthServer({
      stored: base.oauthServer,
      patch: { enabled: true },
      slug: 'a',
      hostUrl: HOST,
    });
    assert.match(r.error ?? '', /loginUrl/);
  });

  it('buildRealmSettingsWrite validates and freezes through the write body', () => {
    const { settings } = buildRealmSettingsWrite({
      base,
      input: { oauthServer: { enabled: true, loginUrl: 'https://l.io', issuer: 'x' } },
      oauthServerContext: { slug: 'acme', hostUrl: HOST },
    });
    assert.equal(settings.oauthServer?.enabled, true);
    assert.equal(
      settings.oauthServer?.issuer,
      'https://api.example.com/hook/authentication/oidc/acme',
    );
    assert.throws(
      () =>
        buildRealmSettingsWrite({
          base,
          input: { oauthServer: { enabled: true } },
          oauthServerContext: { slug: 'acme', hostUrl: HOST },
        }),
      e => getConduitCode(e) === 'REALM_SETTINGS_INVALID',
    );
    assert.throws(
      () => sanitizeRealmInput({ oauthServer: { consentMode: 'x' } }),
      e => getConduitCode(e) === 'REALM_SETTINGS_INVALID',
    );
  });

  it('arrays replace on write', () => {
    const { settings } = buildRealmSettingsWrite({
      base,
      input: { oauthServer: { allowedScopes: ['openid'] } },
    });
    assert.deepEqual(settings.oauthServer?.allowedScopes, ['openid']);
  });

  it('locks the slug while enabled or once an issuer is frozen, even with force', () => {
    assert.equal(isOauthServerSlugLocked(undefined), false);
    assert.equal(isOauthServerSlugLocked({ enabled: true }), true);
    assert.equal(
      isOauthServerSlugLocked({ enabled: false, issuer: 'https://x/y' }),
      true,
    );
    for (const stored of [{ enabled: true }, { issuer: 'https://x/y' }]) {
      assert.throws(
        () => resolveSlugChange('old', 'new', true, stored),
        e => getConduitCode(e) === 'REALM_SLUG_LOCKED',
      );
    }
    assert.equal(
      resolveSlugChange('old', 'old', undefined, { enabled: true }),
      undefined,
    );
    assert.equal(resolveSlugChange('old', 'new', true, { enabled: false }), 'new');
  });

  it('reserves the OIDC endpoint names as slugs', () => {
    assert.equal(assertValidSlug('token'), 'token');
    for (const slug of [
      'well-known',
      'jwks',
      'authorize',
      'token',
      'userinfo',
      'revoke',
      'resume',
      'global',
    ]) {
      assert.throws(
        () => assertValidSlug(slug, { reserved: true }),
        e => getConduitCode(e) === 'REALM_SLUG_INVALID',
        slug,
      );
    }
    assert.equal(assertValidSlug('acme', { reserved: true }), 'acme');
    assert.throws(
      () => assertValidSlug('global'),
      e => getConduitCode(e) === 'REALM_SLUG_INVALID',
    );
  });

  it('refuses to enable the server on a realm with a reserved slug', () => {
    const r = resolveRealmOAuthServer({
      stored: base.oauthServer,
      patch: { enabled: true, loginUrl: 'https://l.io' },
      slug: 'token',
      hostUrl: HOST,
    });
    assert.match(r.error ?? '', /reserved slug/);
    const off = resolveRealmOAuthServer({
      stored: base.oauthServer,
      patch: { consentMode: 'always' },
      slug: 'token',
      hostUrl: HOST,
    });
    assert.equal(off.error, null);
  });
});

describe('loopback hostUrl', () => {
  const previous = process.env.NODE_ENV;
  const restore = () => {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  };

  it('recognizes loopback urls', () => {
    for (const url of [
      'http://localhost:3000',
      'http://127.0.0.1',
      'http://[::1]:3000/',
      'http://api.localhost',
    ]) {
      assert.equal(isLoopbackHostUrl(url), true, url);
    }
    assert.equal(isLoopbackHostUrl('https://api.example.com'), false);
    assert.equal(isLoopbackHostUrl(''), false);
  });

  it('refuses a loopback hostUrl in production only, global and realm', () => {
    const enable = { enabled: true, loginUrl: 'https://l.io' };
    const run = () => ({
      global: prepareOAuthServerConfigUpdate(
        { oauthServer: {} },
        { oauthServer: enable },
        'http://localhost:3000',
      ),
      realm: resolveRealmOAuthServer({
        stored: defaultOAuthServerSettings(),
        patch: enable,
        slug: 'acme',
        hostUrl: 'http://localhost:3000',
      }),
    });
    try {
      process.env.NODE_ENV = 'production';
      const prod = run();
      assert.match(prod.global.error ?? '', /not localhost/);
      assert.match(prod.realm.error ?? '', /not localhost/);
      assert.equal('hostError' in prod.global && prod.global.hostError, true);
      assert.equal(prod.realm.hostError, true);
      process.env.NODE_ENV = 'development';
      const dev = run();
      assert.equal(dev.global.error, null);
      assert.equal(dev.realm.error, null);
    } finally {
      restore();
    }
  });
});

describe('realm export', () => {
  const stored = {
    ...defaultRealmSettings(),
    oauthServer: {
      ...defaultOAuthServerSettings(),
      enabled: true,
      issuer: 'https://api.example.com/hook/authentication/oidc/acme',
      loginUrl: 'https://l.io',
    },
  };

  it('exports the settings without the issuer', () => {
    const exported = exportRealmSettings(stored, new Map()) as any;
    assert.equal(exported.oauthServer.enabled, true);
    assert.equal(exported.oauthServer.loginUrl, 'https://l.io');
    assert.equal('issuer' in exported.oauthServer, false);
  });

  it('import ignores a file issuer, recomputes it, and keeps a frozen one', () => {
    const exported = exportRealmSettings(stored, new Map());
    const parsed = parseImportedRealm({
      realm: { enabled: true, slug: 'acme' },
      realmSettings: {
        ...exported,
        oauthServer: { ...(exported.oauthServer as object), issuer: 'https://evil' },
      },
    });
    assert.equal(parsed.enabled, true);
    if (!parsed.enabled) return;
    const fresh = buildImportedSettings({
      input: parsed.input,
      oauthServerContext: { slug: 'acme', hostUrl: 'https://new.example.com' },
    });
    assert.equal(
      fresh.settings.oauthServer?.issuer,
      'https://new.example.com/hook/authentication/oidc/acme',
    );
    const kept = buildImportedSettings({
      input: parsed.input,
      existingOAuthServer: stored.oauthServer,
      oauthServerContext: { slug: 'acme', hostUrl: 'https://new.example.com' },
    });
    assert.equal(kept.settings.oauthServer?.issuer, stored.oauthServer.issuer);
  });
});

describe('realm import and oauthServer', () => {
  const stored = {
    ...defaultOAuthServerSettings(),
    enabled: true,
    issuer: 'https://api.example.com/hook/authentication/oidc/acme',
    loginUrl: 'https://l.io',
  };

  it('keeps the stored oauthServer when the file omits it', () => {
    const built = buildImportedSettings({
      input: { active: true },
      existingOAuthServer: stored,
      oauthServerContext: { slug: 'acme', hostUrl: HOST },
    });
    assert.equal(built.settings.oauthServer?.enabled, true);
    assert.equal(built.settings.oauthServer?.loginUrl, 'https://l.io');
  });

  it('an explicit oauthServer block still wins, and a disable is detected', () => {
    const built = buildImportedSettings({
      input: { oauthServer: { enabled: false } },
      existingOAuthServer: stored,
      oauthServerContext: { slug: 'acme', hostUrl: HOST },
    });
    assert.equal(built.settings.oauthServer?.enabled, false);
    assert.equal(oauthServerDisabledBy(stored, built.settings.oauthServer), true);
    assert.equal(oauthServerDisabledBy(stored, stored), false);
    assert.equal(oauthServerDisabledBy(undefined, { enabled: false }), false);
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getConduitCode } from '@conduitplatform/grpc-sdk';
import {
  buildConnectionCreate,
  buildConnectionPatch,
  toConnectionDto,
  toExternalIdentityDto,
} from './oauthConnections.logic.js';

const strict = { allowPrivateHosts: false };
const valid = {
  slug: 'partner',
  displayName: 'Partner',
  issuerUrl: 'https://b.example/hook/authentication/oidc/acme/',
  clientId: 'cid',
  clientSecret: 'secret',
};

function codeOf(fn: () => unknown) {
  try {
    fn();
  } catch (e) {
    return getConduitCode(e as never);
  }
  return undefined;
}

describe('buildConnectionCreate', () => {
  it('applies the defaults and keeps the issuer as given, trimmed', () => {
    const fields = buildConnectionCreate(valid, strict);
    assert.equal(fields.issuerUrl, 'https://b.example/hook/authentication/oidc/acme/');
    assert.equal(fields.connectionType, 'conduit');
    assert.deepEqual(fields.scopes, ['openid', 'email', 'profile']);
    assert.equal(fields.trustEmail, false);
    assert.equal(fields.accountLinking, false);
    assert.equal(fields.enabled, true);
    assert.equal(fields.icon, null);
  });

  it('refuses invalid slugs, built-in names and missing fields', () => {
    for (const body of [
      { ...valid, slug: 'Bad Slug' },
      { ...valid, slug: 'google' },
      { ...valid, displayName: '' },
      { ...valid, clientId: undefined },
      { ...valid, clientSecret: undefined },
      { ...valid, type: 'saml' },
      { ...valid, scopes: [] },
      { ...valid, trustEmail: 'yes' },
      null,
    ]) {
      assert.equal(
        codeOf(() => buildConnectionCreate(body, strict)),
        'OAUTH_CONNECTION_INVALID',
        JSON.stringify(body),
      );
    }
  });

  it('refuses issuers that are not acceptable outbound urls', () => {
    for (const issuerUrl of [
      'http://b.example',
      'https://u:p@b.example',
      'https://b.example?x=1',
      'ftp://b.example',
      'nope',
    ]) {
      assert.equal(
        codeOf(() => buildConnectionCreate({ ...valid, issuerUrl }, strict)),
        'OAUTH_CONNECTION_INVALID',
        issuerUrl,
      );
    }
    assert.doesNotThrow(() =>
      buildConnectionCreate(
        { ...valid, issuerUrl: 'http://localhost:3000' },
        {
          allowPrivateHosts: true,
        },
      ),
    );
  });
});

describe('buildConnectionPatch', () => {
  const existing = { slug: 'partner', issuerUrl: 'https://b.example/oidc' };

  it('keeps the secret when it is omitted or empty and sets it when given', () => {
    assert.equal(
      'clientSecret' in buildConnectionPatch(existing, {}, strict).patch,
      false,
    );
    assert.equal(
      'clientSecret' in
        buildConnectionPatch(existing, { clientSecret: '' }, strict).patch,
      false,
    );
    assert.equal(
      buildConnectionPatch(existing, { clientSecret: 'new' }, strict).patch.clientSecret,
      'new',
    );
  });

  it('never changes the slug', () => {
    assert.equal(
      codeOf(() => buildConnectionPatch(existing, { slug: 'other' }, strict)),
      'OAUTH_CONNECTION_INVALID',
    );
    assert.doesNotThrow(() =>
      buildConnectionPatch(existing, { slug: 'partner' }, strict),
    );
  });

  it('flags an issuer change and drops the discovery cache', () => {
    const same = buildConnectionPatch(
      existing,
      { issuerUrl: ' https://b.example/oidc ' },
      strict,
    );
    assert.equal(same.issuerChanged, false);
    assert.equal('issuerUrl' in same.patch, false);
    const changed = buildConnectionPatch(
      existing,
      { issuerUrl: 'https://c.example' },
      strict,
    );
    assert.equal(changed.issuerChanged, true);
    assert.equal(changed.patch.issuerUrl, 'https://c.example');
    assert.equal(changed.patch.discovery, null);
    // a trailing slash is part of the issuer
    const slash = buildConnectionPatch(
      existing,
      { issuerUrl: 'https://b.example/oidc/' },
      strict,
    );
    assert.equal(slash.issuerChanged, true);
    assert.equal(slash.patch.issuerUrl, 'https://b.example/oidc/');
  });
});

describe('toConnectionDto', () => {
  const record = {
    _id: 'c1',
    slug: 'partner',
    displayName: 'Partner',
    connectionType: 'conduit',
    issuerUrl: 'https://b.example/oidc',
    clientId: 'cid',
    clientSecret: 'super-secret',
    scopes: ['openid'],
    trustEmail: true,
    createdAt: 'x',
    updatedAt: 'y',
  };

  it('has exactly the contract fields and never the secret', () => {
    const dto = toConnectionDto(record, {
      hostUrl: 'https://a.example/',
      linkedUsers: 3,
    });
    assert.deepEqual(Object.keys(dto).sort(), [
      '_id',
      'accountLinking',
      'callbackUrl',
      'clientId',
      'createdAt',
      'displayName',
      'enabled',
      'hasClientSecret',
      'icon',
      'issuerUrl',
      'linkedUsers',
      'scopes',
      'slug',
      'trustEmail',
      'type',
      'updatedAt',
    ]);
    assert.equal(dto.type, 'conduit');
    assert.equal(dto.hasClientSecret, true);
    assert.equal(dto.linkedUsers, 3);
    assert.equal(
      dto.callbackUrl,
      'https://a.example/hook/authentication/conduit/partner',
    );
    assert.equal(JSON.stringify(dto).includes('super-secret'), false);
  });

  it('reports a missing secret', () => {
    const dto = toConnectionDto(
      { ...record, clientSecret: undefined },
      { hostUrl: 'https://a.example', linkedUsers: 0 },
    );
    assert.equal(dto.hasClientSecret, false);
    assert.equal(dto.enabled, true);
  });
});

describe('toExternalIdentityDto', () => {
  it('shapes the identity with its connection', () => {
    assert.deepEqual(
      toExternalIdentityDto(
        { _id: 'i1', connection: 'c1', sub: 'abc', email: 'a@b.co', linkedAt: 'now' },
        { _id: 'c1', slug: 'partner', displayName: 'Partner' },
      ),
      {
        _id: 'i1',
        connection: { _id: 'c1', slug: 'partner', displayName: 'Partner' },
        sub: 'abc',
        email: 'a@b.co',
        linkedAt: 'now',
      },
    );
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getConduitCode, GrpcError } from '@conduitplatform/grpc-sdk';
import {
  buildClientCreate,
  buildClientPatch,
  toOAuthClientDto,
  validateLogo,
  validateRedirectUri,
  validateRedirectUris,
  validateScopes,
  verifyClientSecret,
} from './oauthClients.logic.js';
import { randomSecret, sha256Hex } from '../handlers/oidc/tokens.logic.js';

function invalid(fn: () => unknown, pattern?: RegExp) {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof GrpcError);
    assert.equal(getConduitCode(e), 'OAUTH_CLIENT_INVALID');
    if (pattern) assert.match((e as Error).message, pattern);
    return true;
  });
}

describe('validateRedirectUri', () => {
  it('accepts https for both client types', () => {
    assert.equal(
      validateRedirectUri('https://app.example/cb', 'confidential'),
      'https://app.example/cb',
    );
    assert.equal(
      validateRedirectUri('https://app.example/cb?x=1', 'public'),
      'https://app.example/cb?x=1',
    );
  });

  it('accepts loopback http with any port', () => {
    for (const uri of [
      'http://127.0.0.1:8080/cb',
      'http://localhost/cb',
      'http://[::1]:3000/cb',
    ]) {
      assert.equal(validateRedirectUri(uri, 'public'), uri);
    }
  });

  it('refuses other http hosts', () => {
    invalid(() => validateRedirectUri('http://app.example/cb', 'public'));
    invalid(() => validateRedirectUri('http://localhost.evil.example/cb', 'public'));
  });

  it('accepts dotted private-use schemes for public clients only', () => {
    assert.equal(
      validateRedirectUri('com.example.app:/callback', 'public'),
      'com.example.app:/callback',
    );
    invalid(() => validateRedirectUri('com.example.app:/callback', 'confidential'));
    invalid(() => validateRedirectUri('myapp:/callback', 'public'));
  });

  it('refuses fragments, wildcards, relative and overlong URIs', () => {
    invalid(() => validateRedirectUri('https://app.example/cb#x', 'public'), /fragment/);
    invalid(() => validateRedirectUri('https://*.example/cb', 'public'), /wildcard/);
    invalid(() => validateRedirectUri('/cb', 'public'), /absolute/);
    invalid(() => validateRedirectUri('', 'public'));
    invalid(() => validateRedirectUri(`https://a.example/${'a'.repeat(2048)}`, 'public'));
    invalid(() => validateRedirectUri('javascript:alert(1)', 'public'));
  });
});

describe('validateRedirectUris', () => {
  it('needs between 1 and 20 URIs and drops duplicates', () => {
    invalid(() => validateRedirectUris([], 'public'));
    invalid(() => validateRedirectUris(undefined, 'public'));
    const many = Array.from({ length: 21 }, (_, i) => `https://a.example/${i}`);
    invalid(() => validateRedirectUris(many, 'public'));
    assert.equal(validateRedirectUris(many.slice(0, 20), 'public').length, 20);
    assert.deepEqual(
      validateRedirectUris(['https://a.example/cb', 'https://a.example/cb'], 'public'),
      ['https://a.example/cb'],
    );
  });
});

describe('validateScopes', () => {
  it('requires openid and known scopes', () => {
    assert.deepEqual(validateScopes(['openid', 'email']), ['openid', 'email']);
    invalid(() => validateScopes(['profile']), /openid/);
    invalid(() => validateScopes(['openid', 'admin']), /admin/);
    invalid(() => validateScopes('openid'));
  });
});

describe('validateLogo', () => {
  it('accepts https URLs and clears on empty', () => {
    assert.equal(validateLogo('https://a.example/l.png'), 'https://a.example/l.png');
    assert.equal(validateLogo(''), null);
    assert.equal(validateLogo(null), null);
    invalid(() => validateLogo('http://a.example/l.png'));
    invalid(() => validateLogo('not a url'));
  });
});

describe('buildClientCreate', () => {
  const base = {
    name: ' App ',
    type: 'confidential',
    redirectUris: ['https://a.example/cb'],
  };

  it('applies defaults for a confidential client', () => {
    const fields = buildClientCreate(base);
    assert.equal(fields.name, 'App');
    assert.equal(fields.tokenEndpointAuthMethod, 'client_secret_basic');
    assert.deepEqual(fields.allowedScopes, [
      'openid',
      'profile',
      'email',
      'offline_access',
    ]);
    assert.equal(fields.firstParty, false);
    assert.equal(fields.requirePkce, true);
    assert.equal(fields.disabled, false);
  });

  it('lets only confidential clients turn PKCE off', () => {
    assert.equal(buildClientCreate({ ...base, requirePkce: false }).requirePkce, false);
    invalid(() => buildClientCreate({ ...base, type: 'public', requirePkce: false }));
    invalid(() => buildClientCreate({ ...base, requirePkce: 'no' }));
    assert.equal(
      buildClientCreate({ ...base, type: 'public', requirePkce: true }).requirePkce,
      true,
    );
  });

  it('forces none for public clients and refuses a secret method', () => {
    const fields = buildClientCreate({ ...base, type: 'public' });
    assert.equal(fields.tokenEndpointAuthMethod, 'none');
    invalid(() =>
      buildClientCreate({
        ...base,
        type: 'public',
        tokenEndpointAuthMethod: 'client_secret_post',
      }),
    );
  });

  it('refuses none for confidential clients and bad names or types', () => {
    invalid(() => buildClientCreate({ ...base, tokenEndpointAuthMethod: 'none' }));
    invalid(() => buildClientCreate({ ...base, name: '' }));
    invalid(() => buildClientCreate({ ...base, name: 'a'.repeat(101) }));
    invalid(() => buildClientCreate({ ...base, type: 'other' }));
  });
});

describe('buildClientPatch', () => {
  it('returns only the given fields and keeps the type immutable', () => {
    assert.deepEqual(buildClientPatch({ type: 'public' }, { disabled: true }), {
      disabled: true,
    });
    invalid(() => buildClientPatch({ type: 'public' }, { type: 'confidential' }), /type/);
    assert.deepEqual(buildClientPatch({ type: 'public' }, { type: 'public' }), {});
  });

  it('validates against the stored type', () => {
    invalid(() =>
      buildClientPatch(
        { type: 'confidential' },
        { redirectUris: ['com.example.app:/cb'] },
      ),
    );
    invalid(() =>
      buildClientPatch(
        { type: 'public' },
        { tokenEndpointAuthMethod: 'client_secret_basic' },
      ),
    );
    assert.deepEqual(buildClientPatch({ type: 'public' }, { logo: '' }), { logo: null });
    invalid(() => buildClientPatch({ type: 'public' }, { requirePkce: false }));
    assert.deepEqual(buildClientPatch({ type: 'confidential' }, { requirePkce: false }), {
      requirePkce: false,
    });
  });
});

describe('client secrets', () => {
  it('verifies the matching secret only', () => {
    const secret = randomSecret();
    const hash = sha256Hex(secret);
    assert.match(hash, /^[0-9a-f]{64}$/);
    assert.equal(verifyClientSecret(secret, hash), true);
    assert.equal(verifyClientSecret(`${secret}x`, hash), false);
    assert.equal(verifyClientSecret(secret, ''), false);
    assert.equal(verifyClientSecret(secret, 'zz'), false);
    assert.notEqual(randomSecret(), secret);
  });
});

describe('toOAuthClientDto', () => {
  it('exposes the contract fields and never the secret hash', () => {
    const now = new Date();
    const dto = toOAuthClientDto({
      _id: 'id',
      realm: null,
      clientId: 'cid',
      clientSecretHash: 'h',
      name: 'App',
      clientType: 'public',
      redirectUris: ['https://a.example/cb'],
      allowedScopes: ['openid'],
      tokenEndpointAuthMethod: 'none',
      firstParty: false,
      disabled: false,
      createdAt: now,
      updatedAt: now,
    } as never);
    assert.deepEqual(Object.keys(dto).sort(), [
      '_id',
      'allowedScopes',
      'clientId',
      'createdAt',
      'disabled',
      'firstParty',
      'logo',
      'name',
      'realm',
      'redirectUris',
      'requirePkce',
      'tokenEndpointAuthMethod',
      'type',
      'updatedAt',
    ]);
    assert.equal(dto.type, 'public');
    assert.equal(dto.realm, null);
  });
});

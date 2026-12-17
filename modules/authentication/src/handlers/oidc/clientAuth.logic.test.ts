import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hashClientSecret } from '../../admin/oauthClients.logic.js';
import {
  authenticateClient,
  parseClientCredentials,
  type AuthenticatableClient,
} from './clientAuth.logic.js';
import { OAuthProtocolError } from './oauthError.logic.js';

const basic = (id: string, secret: string) =>
  `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;

function errorOf(fn: () => unknown): OAuthProtocolError {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof OAuthProtocolError);
    return e;
  }
  throw new Error('expected an error');
}

const confidential = (
  method: AuthenticatableClient['tokenEndpointAuthMethod'],
): AuthenticatableClient => ({
  clientType: 'confidential',
  tokenEndpointAuthMethod: method,
  clientSecretHash: hashClientSecret('s3cret'),
});
const publicClient: AuthenticatableClient = {
  clientType: 'public',
  tokenEndpointAuthMethod: 'none',
};

describe('client credential parsing', () => {
  it('reads the Basic header and url-decodes id and secret (RFC 6749 2.3.1)', () => {
    const creds = parseClientCredentials(
      basic(encodeURIComponent('my id'), encodeURIComponent('p:a+b%')),
      {},
    );
    assert.deepEqual(creds, {
      method: 'client_secret_basic',
      clientId: 'my id',
      clientSecret: 'p:a+b%',
    });
  });

  it('reads client_secret_post and public client_id', () => {
    assert.deepEqual(
      parseClientCredentials(undefined, { client_id: 'c', client_secret: 's' }),
      {
        method: 'client_secret_post',
        clientId: 'c',
        clientSecret: 's',
      },
    );
    assert.deepEqual(parseClientCredentials(undefined, { client_id: 'c' }), {
      method: 'none',
      clientId: 'c',
    });
  });

  it('refuses a Basic header combined with a body secret or another body id', () => {
    assert.equal(
      errorOf(() => parseClientCredentials(basic('c', 's'), { client_secret: 's' }))
        .error,
      'invalid_request',
    );
    assert.equal(
      errorOf(() => parseClientCredentials(basic('c', 's'), { client_id: 'other' }))
        .error,
      'invalid_request',
    );
    assert.deepEqual(
      parseClientCredentials(basic('c', 's'), { client_id: 'c' }).clientId,
      'c',
    );
  });

  it('answers 401 invalid_client with a Basic challenge for malformed or missing credentials', () => {
    const malformed = errorOf(() => parseClientCredentials('Basic !!!', {}));
    assert.equal(malformed.error, 'invalid_client');
    assert.equal(malformed.status, 401);
    assert.match(malformed.headers['WWW-Authenticate'], /^Basic/);
    const missing = errorOf(() => parseClientCredentials(undefined, {}));
    assert.equal(missing.error, 'invalid_client');
    assert.equal(missing.headers['WWW-Authenticate'], undefined);
  });
});

describe('client authentication', () => {
  it('accepts the registered method with the right secret', () => {
    authenticateClient(confidential('client_secret_basic'), {
      method: 'client_secret_basic',
      clientId: 'c',
      clientSecret: 's3cret',
    });
    authenticateClient(confidential('client_secret_post'), {
      method: 'client_secret_post',
      clientId: 'c',
      clientSecret: 's3cret',
    });
    authenticateClient(publicClient, { method: 'none', clientId: 'c' });
  });

  it('rejects a wrong secret, a method other than registered and unknown or disabled clients', () => {
    const wrong = errorOf(() =>
      authenticateClient(confidential('client_secret_basic'), {
        method: 'client_secret_basic',
        clientId: 'c',
        clientSecret: 'nope',
      }),
    );
    assert.equal(wrong.status, 401);
    assert.match(wrong.headers['WWW-Authenticate'], /^Basic/);
    const mismatch = errorOf(() =>
      authenticateClient(confidential('client_secret_basic'), {
        method: 'client_secret_post',
        clientId: 'c',
        clientSecret: 's3cret',
      }),
    );
    assert.equal(mismatch.error, 'invalid_client');
    assert.equal(mismatch.headers['WWW-Authenticate'], undefined);
    assert.equal(
      errorOf(() => authenticateClient(null, { method: 'none', clientId: 'c' })).error,
      'invalid_client',
    );
    assert.equal(
      errorOf(() =>
        authenticateClient(
          { ...publicClient, disabled: true },
          { method: 'none', clientId: 'c' },
        ),
      ).error,
      'invalid_client',
    );
  });

  it('does not let a public client present a secret or a confidential one skip it', () => {
    assert.equal(
      errorOf(() =>
        authenticateClient(publicClient, {
          method: 'none',
          clientId: 'c',
          clientSecret: 'x',
        }),
      ).error,
      'invalid_client',
    );
    assert.equal(
      errorOf(() =>
        authenticateClient(confidential('none'), { method: 'none', clientId: 'c' }),
      ).error,
      'invalid_client',
    );
  });
});

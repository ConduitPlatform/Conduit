import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  containsRedactedMarker,
  redactSensitiveConfig,
  restoreRedactedSecrets,
} from './redactSensitiveConfig.ts';

describe('redactSensitiveConfig name matching', () => {
  it('redacts secret-like names and leaves other values untouched', () => {
    const out = redactSensitiveConfig({
      auth: { tokenSecret: 'abc', tokenExpirationTime: 72000, privateKey: 'pk' },
      google: { clientSecret: 'xyz', clientId: 'public-id' },
      aws: { secretAccessKey: 'k', accessKeyId: 'id', secretsRegion: 'eu-west-1' },
      endpoint: { tokenEndpoint: 'https://x' },
      db: { connectionString: 'mongodb://u:p@h/db' },
      oauth: { secretUrl: 'https://s', credentialsUri: 'u', apiKeyID: 'i', apiKey: 'a' },
      empty: { password: '' },
    });
    assert.equal(out.auth.tokenSecret, '[REDACTED]');
    assert.equal(out.auth.tokenExpirationTime, 72000);
    assert.equal(out.auth.privateKey, '[REDACTED]');
    assert.equal(out.google.clientSecret, '[REDACTED]');
    assert.equal(out.google.clientId, 'public-id');
    assert.equal(out.aws.secretAccessKey, '[REDACTED]');
    assert.equal(out.aws.accessKeyId, 'id');
    assert.equal(out.aws.secretsRegion, 'eu-west-1');
    assert.equal(out.endpoint.tokenEndpoint, 'https://x');
    assert.equal(out.db.connectionString, '[REDACTED]');
    assert.equal(out.oauth.secretUrl, 'https://s');
    assert.equal(out.oauth.credentialsUri, 'u');
    assert.equal(out.oauth.apiKeyID, 'i');
    assert.equal(out.oauth.apiKey, '[REDACTED]');
    assert.equal(out.empty.password, '');
  });

  it('recurses into objects and arrays stored under a matching name', () => {
    const out = redactSensitiveConfig({
      credentials: { private_key: 'pem', client_email: 'a@b' },
      secrets: [{ apiKey: 'one' }],
    });
    assert.equal(out.credentials.private_key, '[REDACTED]');
    assert.equal(out.credentials.client_email, 'a@b');
    assert.equal(out.secrets[0].apiKey, '[REDACTED]');
  });

  it('honours the sensitive flag from the schema', () => {
    const schema = { custom: { type: 'String', default: '', sensitive: true } };
    assert.equal(redactSensitiveConfig({ custom: 'v' }, schema).custom, '[REDACTED]');
  });

  it('restores redacted values from the current config', () => {
    const current = {
      auth: { tokenSecret: 'abc', tokenExpirationTime: 1 },
      credentials: { private_key: 'pem' },
    };
    const incoming = redactSensitiveConfig(current);
    assert.equal(containsRedactedMarker(incoming), true);
    const restored = restoreRedactedSecrets(incoming, current);
    assert.deepEqual(restored, current);
    assert.equal(containsRedactedMarker(restored), false);
  });

  it('keeps a new value supplied for a secret field', () => {
    const restored = restoreRedactedSecrets(
      { auth: { tokenSecret: 'new' } },
      { auth: { tokenSecret: 'old' } },
    );
    assert.equal(restored.auth.tokenSecret, 'new');
  });
});

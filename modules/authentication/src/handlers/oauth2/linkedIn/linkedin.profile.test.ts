import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { LINKEDIN_DEFAULT_SCOPES, mapLinkedInProfile } from './linkedin.profile.js';

describe('mapLinkedInProfile', () => {
  it('uses sub as id and keeps a verified email', () => {
    const result = mapLinkedInProfile({
      sub: 'abc',
      email: 'a@example.com',
      email_verified: true,
      name: 'A B',
    });
    assert.equal(result?.id, 'abc');
    assert.equal(result?.email, 'a@example.com');
    assert.equal(result?.data.name, 'A B');
  });

  it('drops an unverified email but keeps it in data', () => {
    const result = mapLinkedInProfile({
      sub: 'abc',
      email: 'a@example.com',
      email_verified: false,
    });
    assert.equal(result?.email, undefined);
    assert.equal(result?.data.email, 'a@example.com');
  });

  it('drops the email when the verification flag is missing or not boolean', () => {
    assert.equal(
      mapLinkedInProfile({ sub: 'abc', email: 'a@example.com' })?.email,
      undefined,
    );
    assert.equal(
      mapLinkedInProfile({
        sub: 'abc',
        email: 'a@example.com',
        email_verified: 'true' as any,
      })?.email,
      undefined,
    );
  });

  it('returns undefined without a sub', () => {
    assert.equal(mapLinkedInProfile(undefined), undefined);
    assert.equal(mapLinkedInProfile({ email: 'a@example.com' } as any), undefined);
  });

  it('defaults to the OpenID Connect scopes', () => {
    assert.deepEqual(LINKEDIN_DEFAULT_SCOPES, ['openid', 'profile', 'email']);
  });
});

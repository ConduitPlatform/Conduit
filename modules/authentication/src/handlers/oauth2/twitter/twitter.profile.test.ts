import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mapTwitterProfile, TWITTER_PROFILE_FIELDS } from './twitter.profile.js';

describe('mapTwitterProfile', () => {
  it('requests the confirmed email field', () => {
    assert.equal(TWITTER_PROFILE_FIELDS, 'user.fields=confirmed_email');
  });

  it('maps the confirmed email to the payload email', () => {
    const result = mapTwitterProfile({
      id: '42',
      name: 'N',
      username: 'n',
      confirmed_email: ' a@example.com ',
    });
    assert.equal(result?.id, '42');
    assert.equal(result?.email, 'a@example.com');
    assert.equal(result?.data.username, 'n');
  });

  it('leaves the email undefined when none is returned', () => {
    const result = mapTwitterProfile({ id: '42', name: 'N', username: 'n' });
    assert.equal(result?.email, undefined);
  });

  it('ignores an empty or non-string email', () => {
    assert.equal(
      mapTwitterProfile({ id: '1', name: 'N', username: 'n', confirmed_email: '' })
        ?.email,
      undefined,
    );
    assert.equal(
      mapTwitterProfile({ id: '1', name: 'N', username: 'n', confirmed_email: 5 as any })
        ?.email,
      undefined,
    );
  });

  it('returns undefined without a profile id', () => {
    assert.equal(mapTwitterProfile(undefined), undefined);
    assert.equal(mapTwitterProfile({ name: 'N', username: 'n' } as any), undefined);
  });
});

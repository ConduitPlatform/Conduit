import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertMasterKeyConfigured,
  isValidMasterKey,
} from '../src/admin/utils/masterKey.ts';

const key = 'a3f1c9d2e8b7a6f5c4d3e2f1a0b9c8d7';

describe('admin master key', () => {
  it('accepts only the exact configured key', () => {
    assert.equal(isValidMasterKey(key, key), true);
    assert.equal(isValidMasterKey(`${key}x`, key), false);
    assert.equal(isValidMasterKey(key.slice(1), key), false);
    assert.equal(isValidMasterKey('wrong', key), false);
  });

  it('rejects every header when no key is configured', () => {
    for (const masterKey of [undefined, '', '   ']) {
      assert.equal(isValidMasterKey('', masterKey), false);
      assert.equal(isValidMasterKey(undefined, masterKey), false);
      assert.equal(isValidMasterKey('some-key', masterKey), false);
    }
  });

  it('rejects missing and non-string headers', () => {
    assert.equal(isValidMasterKey(undefined, key), false);
    assert.equal(isValidMasterKey([key], key), false);
    assert.equal(isValidMasterKey([key, key], key), false);
  });

  it('requires MASTER_KEY at startup', () => {
    const message = /MASTER_KEY must be set\. Generate one with: openssl rand -hex 32/;
    assert.throws(() => assertMasterKeyConfigured({}), message);
    assert.throws(() => assertMasterKeyConfigured({ MASTER_KEY: '' }), message);
    assert.throws(() => assertMasterKeyConfigured({ MASTER_KEY: ' \t\n' }), message);
    assert.throws(() => assertMasterKeyConfigured({ masterkey: key }), message);
    assert.doesNotThrow(() => assertMasterKeyConfigured({ MASTER_KEY: key }));
  });

  it('rejects the historical default key in any letter case', () => {
    for (const value of ['M4ST3RK3Y', 'm4st3rk3y', ' M4st3rK3y ']) {
      assert.throws(
        () => assertMasterKeyConfigured({ MASTER_KEY: value }),
        /well-known default/,
      );
    }
  });
});

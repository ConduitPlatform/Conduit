import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import convict from 'convict';
import AppConfigSchema from './config.js';

describe('storage config defaults', () => {
  it('defaults to active with the local provider', () => {
    const config = convict(AppConfigSchema).getProperties();
    assert.equal(config.active, true);
    assert.equal(config.provider, 'local');
  });

  it('defaults the ownership and upload limit settings', () => {
    const config = convict(AppConfigSchema).getProperties();
    assert.equal(config.enforceFileOwnership, true);
    assert.equal(config.legacyUnownedFileAccess, 'authenticated');
    assert.equal(config.maxFileSize, 50 * 1024 * 1024);
    assert.equal(config.privateFileReadAccess, 'authenticated');
    assert.deepEqual(config.uploadRateLimit, { maxRequests: 60, resetInterval: 3600 });
  });
});

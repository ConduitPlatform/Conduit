import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildUploadUrlOptions } from './index.js';

describe('Google upload URL options', () => {
  it('signs a v4 write URL without extra headers clients would need to send', () => {
    const options = buildUploadUrlOptions(1000, 25) as Record<string, unknown>;
    assert.equal(options.version, 'v4');
    assert.equal(options.action, 'write');
    assert.equal(options.extensionHeaders, undefined);
  });
});

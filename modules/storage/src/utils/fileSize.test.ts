import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getConduitCode } from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import {
  assertBase64WithinLimit,
  assertDeclaredSizeWithinLimit,
  base64DecodedSize,
  getMaxFileSize,
} from './index.js';

const originalConfig = ConfigController.getInstance().config;

afterEach(() => {
  ConfigController.getInstance().config = originalConfig;
});

describe('file size limit', () => {
  it('computes decoded base64 size without decoding', () => {
    for (const text of ['', 'a', 'ab', 'abc', 'abcd', 'hello world']) {
      const encoded = Buffer.from(text).toString('base64');
      assert.equal(base64DecodedSize(encoded), Buffer.byteLength(text));
    }
  });

  it('falls back to 50 MB when unconfigured', () => {
    ConfigController.getInstance().config = {};
    assert.equal(getMaxFileSize(), 50 * 1024 * 1024);
  });

  it('rejects declared sizes and data above the limit', () => {
    ConfigController.getInstance().config = { maxFileSize: 4 };
    assertDeclaredSizeWithinLimit(4);
    assertDeclaredSizeWithinLimit(undefined);
    assertBase64WithinLimit(Buffer.from('abcd').toString('base64'));
    for (const run of [
      () => assertDeclaredSizeWithinLimit(5),
      () => assertBase64WithinLimit(Buffer.from('abcde').toString('base64')),
    ]) {
      assert.throws(run, (error: unknown) => getConduitCode(error) === 'FILE_TOO_LARGE');
    }
  });
});

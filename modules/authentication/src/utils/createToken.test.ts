import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getConduitCode } from '@conduitplatform/grpc-sdk';
import { ModuleError } from '@conduitplatform/module-tools';
import { AuthUtils } from './index.js';

describe('AuthUtils.createToken', () => {
  it('rejects a missing user id with a typed error', async () => {
    await assert.rejects(
      AuthUtils.createToken('', {}, 'TEST_TOKEN'),
      (error: unknown) =>
        error instanceof ModuleError && getConduitCode(error) === 'USER_ID_REQUIRED',
    );
  });
});

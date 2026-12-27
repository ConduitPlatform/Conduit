import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ConduitRouter } from '../Router.js';

class TestRouter extends ConduitRouter {
  constructor(grpcSdk: ConduitGrpcSdk) {
    super(grpcSdk);
  }

  protected _refreshRouter() {}
  store() {
    this.storeInCache('key', {}, 1);
  }
}

describe('route cache', () => {
  it('ignores a failed cache write', async () => {
    (ConduitGrpcSdk as any)._Logger = { error: () => {}, warn: () => {} };
    let writes = 0;
    const grpcSdk = {
      state: {
        setKey: () => {
          writes++;
          return Promise.reject(new Error('redis unavailable'));
        },
      },
    } as unknown as ConduitGrpcSdk;
    new TestRouter(grpcSdk).store();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(writes, 1);
  });
});

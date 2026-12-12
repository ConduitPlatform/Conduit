import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { createServer } from 'nice-grpc';
import * as grpc from '@grpc/grpc-js';
import { ConduitGrpcSdk } from './index.js';
import { HealthDefinition } from './protoUtils/grpc_health_check.js';

// checkPeerDirectly over real gRPC on 127.0.0.1: what the peer's own health service ""
// answers, and what a missing service or an unreachable address look like.

const quiet = {
  log: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  verbose: () => {},
  http: () => {},
} as any;

describe('checkPeerDirectly', () => {
  let servingStatus = 2; // NOT_SERVING
  const asked: string[] = [];
  const closers: (() => void)[] = [];
  const sdk = new ConduitGrpcSdk('127.0.0.1:1', 'me', false, quiet);
  (sdk as any).peerCheckTimeoutMs = 300;
  const check = (name: string) =>
    (sdk as any).checkPeerDirectly(name, new AbortController().signal);

  after(async () => {
    for (const name of ['health', 'bare', 'gone']) sdk.getModule(name)?.closeConnection();
    closers.splice(0).forEach(close => close());
  });

  it('reports the "" status of the peer, and a peer without health service', async () => {
    const health = createServer();
    health.add(HealthDefinition, {
      check: async (req: { service: string }) => {
        asked.push(req.service);
        return { status: servingStatus };
      },
      watch: async function* () {},
    } as any);
    const port = await health.listen('127.0.0.1:0');
    closers.push(() => void health.forceShutdown());
    sdk.createModuleClient('health', `127.0.0.1:${port}`);
    assert.equal(await check('health'), 'not-serving');
    servingStatus = 1;
    assert.equal(await check('health'), 'serving');
    assert.deepEqual(asked, ['', '']);

    const bare = new grpc.Server();
    const barePort = await new Promise<number>((resolve, reject) =>
      bare.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (e, p) =>
        e ? reject(e) : resolve(p),
      ),
    );
    closers.push(() => bare.forceShutdown());
    sdk.createModuleClient('bare', `127.0.0.1:${barePort}`);
    assert.equal(await check('bare'), 'unimplemented');
  });

  it('is unreachable, within the timeout, for an address nobody serves', async () => {
    sdk.createModuleClient('gone', '127.0.0.1:1');
    const started = Date.now();
    assert.equal(await check('gone'), 'unreachable');
    assert.ok(Date.now() - started < 1500, `took ${Date.now() - started}ms`);
  });

  it('stops when the caller aborts', async () => {
    const controller = new AbortController();
    controller.abort();
    assert.equal(
      await (sdk as any).checkPeerDirectly('gone', controller.signal),
      'unreachable',
    );
  });
});

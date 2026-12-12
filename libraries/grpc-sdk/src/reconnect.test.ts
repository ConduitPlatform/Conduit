import assert from 'node:assert/strict';
import { after, afterEach, describe, it } from 'node:test';
import {
  createChannel,
  createClient,
  createServer,
  ServerError,
  Status,
} from 'nice-grpc';
import { ConduitGrpcSdk } from './index.js';
import { Core } from './modules/core/index.js';
import { Config } from './modules/config/index.js';
import { ConfigDefinition } from './protoUtils/core.js';
import { HealthDefinition } from './protoUtils/grpc_health_check.js';
import { Backoff } from './utilities/backoff.js';
import { StreamRestartPolicy } from './utilities/singleFlight.js';

// The SDK against a fake core on 127.0.0.1, over real gRPC. What is checked is what
// core sees: how many registrations and module-list streams a module causes.

const quiet = {
  log: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  verbose: () => {},
  http: () => {},
} as any;

const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));

async function until(condition: () => boolean, what: string, limitMs = 4000) {
  const deadline = Date.now() + limitMs;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await tick(2);
  }
}

class FakeCore {
  registrations = 0;
  streamsOpened = 0;
  streamsOpen = 0;
  configUnavailable = false;
  private readonly enders = new Set<() => void>();
  private server?: ReturnType<typeof createServer>;

  /** @param port 0 picks a free one */
  async start(port = 0): Promise<number> {
    const self = this;
    const gate = () => {
      if (this.configUnavailable) throw new ServerError(Status.UNAVAILABLE, 'not ready');
    };
    const server = createServer();
    server.add(ConfigDefinition, {
      // not needed here, but a service must answer all its methods
      get: async () => ({ data: '{}' }),
      configure: async () => ({ result: '{}' }),
      moduleExists: async () => ({ url: '' }),
      getServerConfig: async () => ({ data: '{}' }),
      getRedisDetails: async () => ({}),
      getModuleUrlByName: async () => ({ moduleUrl: '' }),
      deleteConfig: async () => ({}),
      moduleHealthProbe: async () => ({}),
      registerModule: async () => {
        gate();
        this.registrations++;
        return { result: true };
      },
      moduleList: async () => {
        gate();
        return { modules: [] };
      },
      watchModules: async function* (_req: unknown, ctx: { signal: AbortSignal }) {
        gate();
        self.streamsOpened++;
        self.streamsOpen++;
        let end!: () => void;
        const ended = new Promise<void>(resolve => (end = resolve));
        self.enders.add(end);
        const onAbort = () => end();
        ctx.signal.addEventListener('abort', onAbort);
        try {
          await ended;
        } finally {
          self.enders.delete(end);
          self.streamsOpen--;
          ctx.signal.removeEventListener('abort', onAbort);
        }
      },
    } as any);
    server.add(HealthDefinition, {
      check: async () => ({ status: 1 }),
      watch: async function* () {},
    } as any);
    this.server = server;
    return server.listen(`127.0.0.1:${port}`);
  }

  /** The server ends the streams normally (max connection age). */
  endStreams() {
    for (const end of [...this.enders]) end();
  }

  async kill() {
    await this.server?.forceShutdown();
  }
}

const cores: FakeCore[] = [];
const sdks: ConduitGrpcSdk[] = [];
const closers: (() => void)[] = [];

afterEach(async () => {
  for (const sdk of sdks.splice(0)) {
    sdk.beginShutdown();
    sdk.config.closeConnection();
    (sdk as any)._core?.closeConnection();
  }
  closers.splice(0).forEach(close => close());
  await Promise.all(cores.splice(0).map(core => core.kill()));
});
after(() => {});

async function startCore() {
  const core = new FakeCore();
  cores.push(core);
  const port = await core.start();
  return { core, port };
}

/**
 * A module that registered with core and follows its module list, as module-tools
 * sets it up, with the timers shortened.
 */
async function startModule(port: number) {
  const sdk = new ConduitGrpcSdk(`127.0.0.1:${port}`, 'mod', true, quiet, () => 1);
  sdks.push(sdk);
  (sdk as any).newCoreBackoff = () => new Backoff(2, 4);
  (sdk as any)._core = new Core('mod', `127.0.0.1:${port}`);
  const config = new Config(
    'mod',
    `127.0.0.1:${port}`,
    (sdk as any)._serviceHealthStatusGetter,
  );
  // core answers a retryable failure with the client's own retries, which take
  // seconds; the loops under test are the SDK's, so go without
  const channel = createChannel(`127.0.0.1:${port}`);
  closers.push(() => channel.close());
  (config as any)._client = createClient(ConfigDefinition, channel);
  (config as any).newRegistrationBackoff = () => new Backoff(1, 2);
  (config as any).streamRestart = new StreamRestartPolicy(1, 2, 10_000);
  (sdk as any)._config = config;
  (sdk as any)._initialized = true;
  await sdk.connectToCore();
  await config.registerModule('mod', '127.0.0.1:5555', 1);
  sdk.watchModules();
  return sdk;
}

/** Lets late duplicates show up before the counts are read. */
const settle = () => tick(100);

describe('reconnect orchestration', () => {
  it('re-registers once and keeps one stream when core ends the stream normally', async () => {
    const { core, port } = await startCore();
    await startModule(port);
    await until(() => core.streamsOpen === 1, 'the first stream');
    assert.equal(core.registrations, 1);

    core.endStreams();
    await until(() => core.streamsOpened === 2, 'the second stream');
    await settle();
    assert.equal(core.registrations, 2);
    assert.equal(core.streamsOpened, 2);
    assert.equal(core.streamsOpen, 1);

    core.endStreams();
    await until(() => core.streamsOpened === 3, 'the third stream');
    await settle();
    assert.equal(core.registrations, 3);
    assert.equal(core.streamsOpen, 1);
  });

  it('re-registers once and keeps one stream when core is killed and restarted', async () => {
    const first = await startCore();
    await startModule(first.port);
    await until(() => first.core.streamsOpen === 1, 'the first stream');

    await first.core.kill();
    const second = new FakeCore();
    cores.push(second);
    await second.start(first.port);
    await until(() => second.streamsOpen === 1, 'a stream to the new core');
    await settle();
    assert.equal(second.registrations, 1);
    assert.equal(second.streamsOpened, 1);
    assert.equal(second.streamsOpen, 1);
  });

  it('does not start a second recovery when the notification repeats', async () => {
    const { core, port } = await startCore();
    const sdk = await startModule(port);
    await until(() => core.streamsOpen === 1, 'the first stream');
    // the server is slow to answer health, so that both notifications meet
    const check = (sdk as any).core.check.bind((sdk as any).core);
    (sdk as any).core.check = async () => {
      await tick(20);
      return check();
    };
    const emitter = sdk.config.getModuleWatcher();
    core.endStreams();
    await until(() => core.streamsOpen === 0, 'the stream to end');
    emitter.emit('core-status-update', 0);
    emitter.emit('core-status-update', 0);
    await until(() => core.streamsOpened === 2, 'the second stream');
    await settle();
    assert.equal(core.registrations, 2);
    assert.equal(core.streamsOpen, 1);
  });

  it('registers once core answers again after being unavailable for a while', async () => {
    const { core, port } = await startCore();
    await startModule(port);
    await until(() => core.streamsOpen === 1, 'the first stream');

    core.configUnavailable = true;
    core.endStreams();
    await tick(50); // the SDK keeps trying, none of it gets through
    assert.equal(core.registrations, 1);
    assert.equal(core.streamsOpen, 0);

    core.configUnavailable = false;
    await until(() => core.streamsOpen === 1, 'the stream after recovery');
    await until(() => core.registrations >= 2, 'the registration');
    // a retry that was already in flight when the next attempt began may also get
    // through: registration is idempotent, so what matters is that it ends
    const registered = core.registrations;
    await settle();
    assert.equal(core.registrations, registered);
    assert.equal(core.streamsOpened, 2); // the first one, and the one after recovery
    assert.equal(core.streamsOpen, 1);
  });
});

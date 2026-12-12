import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Config } from './index.js';
import { HealthCheckStatus } from '../../types/index.js';
import { StreamRestartPolicy } from '../../utilities/singleFlight.js';
import { Backoff } from '../../utilities/backoff.js';

const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));

async function until(condition: () => boolean, what: string) {
  for (let i = 0; i < 400; i++) {
    if (condition()) return;
    await tick(2);
  }
  assert.fail(`timed out waiting for ${what}`);
}

function grpcError(code: number) {
  return Object.assign(new Error(`grpc ${code}`), { code });
}

type Fake = {
  registrations: any[];
  registerFailures: number;
  listFails: boolean;
  streams: number;
  /** what an opened stream does */
  stream: () => AsyncIterable<{ modules: any[] }>;
  probe: () => Promise<any>;
  probes: number;
};

function createConfig(health: () => HealthCheckStatus = () => HealthCheckStatus.SERVING) {
  const config = new Config('mod', 'localhost:1', health);
  const fake: Fake = {
    registrations: [],
    registerFailures: 0,
    listFails: false,
    streams: 0,
    stream: async function* () {},
    probe: async () => ({}),
    probes: 0,
  };
  (config as any)._client = {
    registerModule: async (req: any) => {
      fake.registrations.push(req);
      if (fake.registerFailures > 0) {
        fake.registerFailures--;
        throw grpcError(14);
      }
      return { result: true };
    },
    moduleList: async () => {
      if (fake.listFails) throw grpcError(14);
      return { modules: [] };
    },
    watchModules: () => {
      fake.streams++;
      return fake.stream();
    },
    moduleHealthProbe: async () => {
      fake.probes++;
      return fake.probe();
    },
  };
  (config as any).newRegistrationBackoff = () => new Backoff(1, 2);
  (config as any).streamRestart = new StreamRestartPolicy(1, 2, 10_000);
  return { config, fake };
}

describe('Config.reRegister', () => {
  it('does nothing for a module that never registered', async () => {
    const { config, fake } = createConfig();
    assert.equal(await config.reRegister(), true);
    assert.equal(fake.registrations.length, 0);
    config.closeConnection();
  });

  it('repeats the registration with the current health', async () => {
    let health = HealthCheckStatus.UNKNOWN;
    const { config, fake } = createConfig(() => health);
    await config.registerModule('mod', 'mod:5000', HealthCheckStatus.UNKNOWN);
    health = HealthCheckStatus.SERVING;
    assert.equal(await config.reRegister(), true);
    assert.equal(fake.registrations.length, 2);
    assert.deepEqual(fake.registrations[1], {
      moduleName: 'mod',
      url: 'mod:5000',
      healthStatus: HealthCheckStatus.SERVING,
    });
    config.closeConnection();
  });

  it('never sends the invalid SERVICE_UNKNOWN status', async () => {
    const { config, fake } = createConfig(() => HealthCheckStatus.SERVICE_UNKNOWN);
    await config.registerModule('mod', 'mod:5000', HealthCheckStatus.NOT_SERVING);
    await config.reRegister();
    assert.equal(fake.registrations[1].healthStatus, HealthCheckStatus.UNKNOWN);
    config.closeConnection();
  });

  it('retries a failure in the background until it succeeds, without rejecting', async () => {
    const { config, fake } = createConfig();
    await config.registerModule('mod', 'mod:5000', HealthCheckStatus.SERVING);
    fake.registerFailures = 3;
    assert.equal(await config.reRegister(), false);
    await until(() => fake.registrations.length === 5, 'the retries');
    await tick(20);
    assert.equal(fake.registrations.length, 5); // 1 + 3 failed + 1 success, then stops
    config.closeConnection();
  });

  it('stops retrying when a newer re-registration supersedes it', async () => {
    const { config, fake } = createConfig();
    await config.registerModule('mod', 'mod:5000', HealthCheckStatus.SERVING);
    fake.registerFailures = 1000;
    await config.reRegister();
    fake.registerFailures = 0;
    assert.equal(await config.reRegister(), true);
    const sent = fake.registrations.length;
    await tick(30);
    assert.equal(fake.registrations.length, sent);
    config.closeConnection();
  });
});

describe('Config.moduleHealthProbe', () => {
  it('re-registers when core answers NOT_FOUND', async () => {
    const { config, fake } = createConfig();
    await config.registerModule('mod', 'mod:5000', HealthCheckStatus.SERVING);
    fake.probe = async () => {
      throw grpcError(5);
    };
    config.moduleHealthProbe('mod', 'mod:5000');
    await until(() => fake.registrations.length === 2, 're-registration');
    config.closeConnection();
  });

  it('does not re-register on other failures or on success', async () => {
    const { config, fake } = createConfig();
    await config.registerModule('mod', 'mod:5000', HealthCheckStatus.SERVING);
    fake.probe = async () => {
      throw grpcError(14);
    };
    config.moduleHealthProbe('mod', 'mod:5000');
    fake.probe = async () => ({});
    config.moduleHealthProbe('mod', 'mod:5000');
    await until(() => fake.probes === 2, 'probes');
    await tick(20);
    assert.equal(fake.registrations.length, 1);
    config.closeConnection();
  });
});

describe('Config.watchModules', () => {
  it('opens a single stream however often it is asked', async () => {
    const { config, fake } = createConfig();
    let end!: () => void;
    fake.stream = async function* () {
      await new Promise<void>(resolve => (end = resolve));
    };
    const updates: any[] = [];
    config.getModuleWatcher().on('serving-modules-update', m => updates.push(m));
    const runs = [config.watchModules(), config.watchModules(), config.watchModules()];
    await until(() => fake.streams === 1, 'the stream');
    await tick(20);
    assert.equal(fake.streams, 1);
    assert.equal(updates.length, 1); // the initial list
    end();
    await Promise.all(runs);
    config.closeConnection();
  });

  it('treats a normal end like an error: signals recovery, then allows a new stream', async () => {
    const { config, fake } = createConfig();
    const recoveries: unknown[] = [];
    config.getModuleWatcher().on('core-status-update', s => recoveries.push(s));
    await config.watchModules(); // the fake stream ends at once
    assert.equal(recoveries.length, 1);
    await config.watchModules();
    assert.equal(recoveries.length, 2);
    assert.equal(fake.streams, 2);
    config.closeConnection();
  });

  it('signals recovery, without rejecting, when the stream or the list fails', async () => {
    const { config, fake } = createConfig();
    const recoveries: unknown[] = [];
    config.getModuleWatcher().on('core-status-update', s => recoveries.push(s));
    fake.stream = async function* () {
      throw grpcError(14);
    };
    await config.watchModules();
    assert.equal(recoveries.length, 1);
    fake.listFails = true;
    await config.watchModules();
    assert.equal(recoveries.length, 2);
    assert.equal(fake.streams, 1); // the failed list never reached the stream
    config.closeConnection();
  });

  it('survives a faulty list listener', async () => {
    const { config, fake } = createConfig();
    fake.stream = async function* () {
      yield { modules: [] };
      yield { modules: [] };
    };
    let calls = 0;
    config.getModuleWatcher().on('serving-modules-update', () => {
      calls++;
      throw new Error('listener bug');
    });
    const logger = (await import('../../utilities/GrpcSdkContext.js')).getLogger();
    const original = logger.error;
    logger.error = () => undefined as any;
    try {
      await config.watchModules();
    } finally {
      logger.error = original;
    }
    assert.equal(calls, 3); // initial list + two stream messages
    config.closeConnection();
  });
});

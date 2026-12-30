import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Config, isPermanentRegistrationError, RE_REGISTERED_EVENT } from './index.js';
import { getLogger, setLogger } from '../../utilities/GrpcSdkContext.js';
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
  coreInstanceId: string;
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
    coreInstanceId: 'core-1',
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
      return { result: true, coreInstanceId: fake.coreInstanceId };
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

describe('Config re-registered event', () => {
  it('is emitted when core accepted the repeated registration, not before the module registered', async () => {
    const { config } = createConfig();
    let emitted = 0;
    config.getModuleWatcher().on(RE_REGISTERED_EVENT, () => emitted++);
    await config.reRegister(); // nothing was registered, nothing sent
    assert.equal(emitted, 0);
    await config.registerModule('mod', 'mod:5000', HealthCheckStatus.SERVING);
    assert.equal(emitted, 0); // the first registration is not a re-registration
    assert.equal(await config.reRegister(), true);
    assert.equal(emitted, 1);
    config.closeConnection();
  });

  it('asks for a replay only for a core it has not registered with before', async () => {
    const { config, fake } = createConfig();
    await config.registerModule('mod', 'mod:5000', HealthCheckStatus.SERVING);
    const seen: boolean[] = [];
    config
      .getModuleWatcher()
      .on(RE_REGISTERED_EVENT, (info: { replayNeeded: boolean }) =>
        seen.push(info.replayNeeded),
      );
    await config.reRegister(); // same core as at startup
    // a stream recycle no longer matters, only who answers
    (config as any).recycled = true;
    await config.reRegister();
    fake.coreInstanceId = 'core-2'; // rollout
    await config.reRegister();
    await config.reRegister();
    fake.coreInstanceId = 'core-1'; // the old pod answers again
    await config.reRegister();
    fake.coreInstanceId = ''; // an older core
    await config.reRegister();
    await config.reRegister();
    assert.deepEqual(seen, [false, false, true, false, false, true, true]);
    config.closeConnection();
  });

  it('suppresses the replay after a quiet recycle only for an older core (no id)', async () => {
    const { config, fake } = createConfig();
    await config.registerModule('mod', 'mod:5000', HealthCheckStatus.SERVING);
    const seen: boolean[] = [];
    config
      .getModuleWatcher()
      .on(RE_REGISTERED_EVENT, (info: { replayNeeded: boolean }) =>
        seen.push(info.replayNeeded),
      );
    (config as any).lastQuietRecycleAt = Date.now();
    fake.coreInstanceId = '';
    await config.reRegister(); // older core, just recycled: the same process
    fake.coreInstanceId = 'core-9';
    await config.reRegister(); // a new id replays whatever the recycle says
    (config as any).lastQuietRecycleAt = Date.now() - 60_000;
    fake.coreInstanceId = '';
    await config.reRegister(); // older core, long after the recycle: replay
    assert.deepEqual(seen, [false, true, true]);
    config.closeConnection();
  });

  it('is emitted once a background retry succeeded, not for the failures', async () => {
    const { config, fake } = createConfig();
    await config.registerModule('mod', 'mod:5000', HealthCheckStatus.SERVING);
    let emitted = 0;
    config.getModuleWatcher().on(RE_REGISTERED_EVENT, () => emitted++);
    fake.registerFailures = 3;
    assert.equal(await config.reRegister(), false);
    assert.equal(emitted, 0);
    await until(() => emitted === 1, 'the event after the retries');
    await tick(20);
    assert.equal(emitted, 1);
    config.closeConnection();
  });

  it('is not emitted after shutdown began, and a throwing listener does not break registration', async () => {
    const { config } = createConfig();
    await config.registerModule('mod', 'mod:5000', HealthCheckStatus.SERVING);
    config.getModuleWatcher().on(RE_REGISTERED_EVENT, () => {
      throw new Error('listener bug');
    });
    const previous = getLogger();
    setLogger({ ...previous, error: () => {} } as never);
    try {
      assert.equal(await config.reRegister(), true);
    } finally {
      setLogger(previous);
    }
    let emitted = 0;
    config.getModuleWatcher().removeAllListeners(RE_REGISTERED_EVENT);
    config.getModuleWatcher().on(RE_REGISTERED_EVENT, () => emitted++);
    config.beginShutdown();
    await config.reRegister();
    assert.equal(emitted, 0);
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

/** Collects what the SDK logs, as `level: message`, while `run` executes. */
async function captureLogs(run: () => Promise<void>) {
  const lines: string[] = [];
  const previous = getLogger();
  const rec = (level: string) => (m: unknown) => {
    lines.push(`${level}: ${(m as Error)?.message ?? m}`);
  };
  setLogger({
    log: rec('log'),
    info: rec('info'),
    warn: rec('warn'),
    error: rec('error'),
    verbose: rec('verbose'),
    http: rec('http'),
  } as any);
  try {
    await run();
  } finally {
    setLogger(previous);
  }
  return lines;
}

describe('Config.watchModules orchestration', () => {
  it('releases the stream only after the restart delay', async () => {
    const { config, fake } = createConfig();
    (config as any).streamRestart = new StreamRestartPolicy(40, 40, 10_000);
    const first = config.watchModules(); // its stream ends at once
    await until(() => fake.streams === 1, 'the first stream');
    await tick(10); // now waiting out the delay
    await config.watchModules(); // must not open a second stream meanwhile
    assert.equal(fake.streams, 1);
    await first;
    config.closeConnection();
  });

  it('stops the registration retries of the connection whose stream ended', async () => {
    const { config, fake } = createConfig();
    await config.registerModule('mod', 'mod:5000', HealthCheckStatus.SERVING);
    fake.registerFailures = 1_000_000;
    assert.equal(await config.reRegister(), false);
    await until(() => fake.registrations.length >= 4, 'retries running');
    await config.watchModules(); // the stream ends at once, nothing re-registers
    const sent = fake.registrations.length;
    await tick(30);
    const after = fake.registrations.length;
    fake.registerFailures = 0; // lets a retry loop that did not stop end
    assert.equal(after, sent);
    config.closeConnection();
  });

  it('logs a stream that was healthy for a while ending as one info line', async () => {
    const { config } = createConfig();
    (config as any).streamRestart = new StreamRestartPolicy(1, 2, 0);
    const details: any[] = [];
    config.getModuleWatcher().on('core-status-update', (_s, d) => details.push(d));
    const lines = await captureLogs(() => config.watchModules());
    assert.deepEqual(lines, [
      'info: Stream to core recycled, reconnecting (ended by the server)',
    ]);
    assert.equal(details[0].quiet, true);
    const slow = await captureLogs(async () => details[0].onSlow());
    assert.deepEqual(slow, ['warn: Core unhealthy']);
    config.closeConnection();
  });

  it('logs the failure and core as unhealthy when the stream did not live long', async () => {
    const { config, fake } = createConfig();
    fake.stream = async function* () {
      throw grpcError(14);
    };
    const details: any[] = [];
    config.getModuleWatcher().on('core-status-update', (_s, d) => details.push(d));
    const lines = await captureLogs(() => config.watchModules());
    assert.deepEqual(lines, [
      'warn: Module stream to core failed: grpc 14',
      'warn: Core unhealthy',
    ]);
    assert.equal(details[0].quiet, false);
    config.closeConnection();
  });

  it('reports a permanent moduleList failure once a minute', async () => {
    const { config, fake } = createConfig();
    (config as any)._client.moduleList = async () => {
      throw grpcError(7);
    };
    const details: any[] = [];
    config.getModuleWatcher().on('core-status-update', (_s, d) => details.push(d));
    const lines = await captureLogs(async () => {
      await config.watchModules();
      await config.watchModules();
      await config.watchModules();
    });
    assert.equal(lines.filter(l => /stream to core failed/.test(l)).length, 1);
    assert.deepEqual(
      details.map(d => d.quiet),
      [false, true, true],
    );
    assert.equal(fake.streams, 0);
    config.closeConnection();
  });
});

describe('Config registration errors', () => {
  it('knows the permanent codes', () => {
    for (const code of [3, 7, 16])
      assert.equal(isPermanentRegistrationError(grpcError(code)), true);
    for (const code of [1, 5, 14])
      assert.equal(isPermanentRegistrationError(grpcError(code)), false);
    assert.equal(isPermanentRegistrationError(new Error('x')), false);
    assert.equal(isPermanentRegistrationError(undefined), false);
  });

  it('does not retry a permanent refusal and logs it once', async () => {
    const { config, fake } = createConfig();
    await config.registerModule('mod', 'mod:5000', HealthCheckStatus.SERVING);
    (config as any)._client.registerModule = async (req: any) => {
      fake.registrations.push(req);
      throw grpcError(7);
    };
    const lines = await captureLogs(async () => {
      assert.equal(await config.reRegister(), false);
      await tick(30);
    });
    assert.equal(fake.registrations.length, 2);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^error: .*refused/);
    config.closeConnection();
  });
});

describe('Config.beginShutdown', () => {
  it('stops registering, probing and streaming, and is idempotent', async () => {
    const { config, fake } = createConfig();
    await config.registerModule('mod', 'mod:5000', HealthCheckStatus.SERVING);
    config.beginShutdown();
    config.beginShutdown();
    assert.equal(await config.reRegister(), true);
    config.moduleHealthProbe('mod', 'mod:5000');
    await config.watchModules();
    await tick(10);
    assert.equal(fake.registrations.length, 1);
    assert.equal(fake.probes, 0);
    assert.equal(fake.streams, 0);
    config.closeConnection();
  });

  it('stops pending registration retries', async () => {
    const { config, fake } = createConfig();
    await config.registerModule('mod', 'mod:5000', HealthCheckStatus.SERVING);
    fake.registerFailures = 1_000_000;
    await config.reRegister();
    await until(() => fake.registrations.length >= 3, 'retries running');
    config.beginShutdown();
    await tick(10); // an attempt in flight may still finish
    const sent = fake.registrations.length;
    await tick(30);
    const after = fake.registrations.length;
    fake.registerFailures = 0; // lets a retry loop that did not stop end
    assert.equal(after, sent);
    config.closeConnection();
  });

  it('is silent when a running stream ends and does not ask for a reconnect', async () => {
    const { config, fake } = createConfig();
    let end!: () => void;
    fake.stream = async function* () {
      await new Promise<void>(resolve => (end = resolve));
    };
    const recoveries: unknown[] = [];
    config.getModuleWatcher().on('core-status-update', s => recoveries.push(s));
    const lines = await captureLogs(async () => {
      const run = config.watchModules();
      await until(() => fake.streams === 1, 'the stream');
      config.beginShutdown();
      end();
      await run;
    });
    assert.deepEqual(lines, []);
    assert.equal(recoveries.length, 0);
    config.closeConnection();
  });
});

describe('Config with several instances of the module', () => {
  const other = (serving: boolean) => [
    { moduleName: 'mod', url: 'localhost:other', serving },
  ];

  async function registered(health?: () => HealthCheckStatus) {
    const { config, fake } = createConfig(health);
    const events: unknown[] = [];
    config.getModuleWatcher().on(RE_REGISTERED_EVENT, info => events.push(info));
    await config.registerModule('mod', 'localhost:mine', HealthCheckStatus.SERVING);
    fake.registrations.length = 0;
    return { config, fake, events, list: (m: unknown) => (config as any).emitModules(m) };
  }

  it('takes over from a listed instance that stays down, and asks for a replay', async t => {
    const { config, fake, events, list } = await registered();
    t.mock.timers.enable({ apis: ['Date'] });
    list(other(false));
    t.mock.timers.tick(9_000);
    list(other(false));
    assert.equal(fake.registrations.length, 0);
    t.mock.timers.tick(1_000);
    list(other(false));
    t.mock.timers.reset();
    await until(() => events.length === 1, 'the take over');
    assert.equal(fake.registrations[0].url, 'localhost:mine');
    assert.deepEqual(events, [{ replayNeeded: true, tookOver: true }]);
    config.closeConnection();
  });

  it('leaves the listed instance alone when it serves again, or this one does not serve', async t => {
    let health = HealthCheckStatus.SERVING;
    const { config, fake, list } = await registered(() => health);
    t.mock.timers.enable({ apis: ['Date'] });
    for (const serving of [false, true, false]) {
      list(other(serving));
      t.mock.timers.tick(9_000);
    }
    health = HealthCheckStatus.NOT_SERVING;
    for (let i = 0; i < 3; i++) {
      list(other(false));
      t.mock.timers.tick(20_000);
    }
    assert.equal(fake.registrations.length, 0);
    config.closeConnection();
  });

  it('takes its place back once it serves when it was taken over while it started', async () => {
    let health = HealthCheckStatus.UNKNOWN;
    const { config, fake, events, list } = await registered(() => health);
    list([{ moduleName: 'mod', url: 'localhost:mine', serving: false }]);
    list(other(true));
    assert.equal(fake.registrations.length, 0);
    health = HealthCheckStatus.SERVING;
    list(other(true));
    await until(() => events.length === 1, 'the registration');
    assert.equal(fake.registrations[0].healthStatus, HealthCheckStatus.SERVING);
    assert.deepEqual(events, [{ replayNeeded: true, tookOver: true }]);
    // only once: later the instance that registered last stays listed
    health = HealthCheckStatus.NOT_SERVING;
    list(other(true));
    health = HealthCheckStatus.SERVING;
    list(other(true));
    assert.equal(fake.registrations.length, 1);
    config.closeConnection();
  });

  it('asks for a replay when a repeated registration replaces the listed instance', async () => {
    const { config, events, list } = await registered();
    list(other(true));
    await config.reRegister();
    list([{ moduleName: 'mod', url: 'localhost:mine', serving: true }]);
    await config.reRegister();
    assert.deepEqual(events, [
      { replayNeeded: true, tookOver: true },
      { replayNeeded: false },
    ]);
    config.closeConnection();
  });
});

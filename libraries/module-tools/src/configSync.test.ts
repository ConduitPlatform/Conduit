// Settings of a module that runs more than once: an admin's change reaches one instance,
// which merges it onto its own config and tells the others over the bus.
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import convict from 'convict';
import { ConfigController, ManagedModule } from '../dist/index.esm.js';

process.env.CONDUIT_SERVER = '127.0.0.1:1';
process.env.GRPC_KEY = process.env.GRPC_KEY || 'x'.repeat(64);

const schema = {
  active: { format: 'Boolean', default: true },
  limit: { format: 'int', default: 1 },
  mail: {
    sender: { format: 'String', default: 'none' },
    host: { format: 'String', default: 'none' },
  },
};

describe('settings of several instances of a module', () => {
  let bus: EventEmitter;
  let stored: Record<string, any>;

  /** An instance that is connected to the bus, before it registers. */
  async function connect() {
    class M extends (ManagedModule as any) {
      configSchema = schema;
      config = convict(schema as any);
      constructor() {
        super('storage');
      }
    }
    const m: any = new M();
    const own = {};
    m.applied = [];
    m.onRegister = async () => {};
    m.preConfig = async (config: unknown) => config;
    m.onConfig = async () => m.applied.push(ConfigController.getInstance().config);
    // like the real bus, it does not hand a message back to its sender
    m.grpcSdk._eventBus = {
      subscribe: (channel: string, callback: (message: string) => void) =>
        bus.on(channel, (from, message) => from !== own && callback(message)),
      publish: (channel: string, message: string) => bus.emit(channel, own, message),
    };
    m.grpcSdk._config = { configure: async () => structuredClone(stored) };
    await m.handleConfigSyncUpdate();
    return m;
  }
  async function start() {
    const m = await connect();
    await m.postRegisterLifecycle();
    return m;
  }
  /** What core does with a change of an admin. */
  function change(m: any, newConfig: Record<string, unknown>) {
    return new Promise<void>((resolve, reject) => {
      const call = { request: { newConfig: JSON.stringify(newConfig) } };
      m.setConfig(call, (error: any, response: any) => {
        if (error) return reject(new Error(error.message));
        stored = JSON.parse(response.updatedConfig);
        resolve();
      });
    });
  }

  beforeEach(() => {
    bus = new EventEmitter();
    stored = convict(schema as any).getProperties();
  });

  it('a change at one keeps the changes that others got', async () => {
    const [a, b] = [await start(), await start()];
    await change(a, { limit: 5 });
    await change(b, { mail: { sender: 'me' } });
    await change(a, { mail: { host: 'smtp' } });
    const expected = { active: true, limit: 5, mail: { sender: 'me', host: 'smtp' } };
    assert.deepEqual(stored, expected);
    for (const m of [a, b]) assert.deepEqual(m.config.getProperties(), expected);
  });

  it('also while the other is still applying an earlier one', async () => {
    const [a, b] = [await start(), await start()];
    let release = () => {};
    b.onConfig = () => new Promise<void>(resolve => (release = resolve));
    await change(a, { limit: 5 });
    await change(a, { mail: { sender: 'me' } });
    const changed = change(b, { mail: { host: 'smtp' } });
    await changed;
    assert.deepEqual(stored, {
      active: true,
      limit: 5,
      mail: { sender: 'me', host: 'smtp' },
    });
    b.onConfig = async () => {};
    release();
  });

  it('also when it arrives while the other starts', async () => {
    const a = await start();
    const b = await connect();
    // the stored config is read before the change, and answered after it
    b.grpcSdk._config.configure = async () => {
      const before = structuredClone(stored);
      await change(a, { limit: 5 });
      return before;
    };
    await b.postRegisterLifecycle();
    assert.equal(b.applied.at(-1).limit, 5);
    await change(b, { mail: { host: 'smtp' } });
    assert.equal(stored.limit, 5);
  });

  it('two changes at one instance do not lose each other', async () => {
    const a = await start();
    a.preConfig = async (config: unknown) => {
      await new Promise(resolve => setTimeout(resolve, 5));
      return config;
    };
    await Promise.all([change(a, { limit: 5 }), change(a, { mail: { host: 'smtp' } })]);
    assert.deepEqual([stored.limit, stored.mail.host], [5, 'smtp']);
  });

  it('a refused change and a broken message leave everything as it is', async () => {
    const [a, b] = [await start(), await start()];
    await change(a, { limit: 5 });
    await assert.rejects(change(b, { limit: 'many' }), /Invalid configuration values/);
    bus.emit('storage:config:update', {}, '{broken');
    await change(b, { mail: { host: 'smtp' } });
    assert.deepEqual([stored.limit, stored.mail.host], [5, 'smtp']);
  });
});

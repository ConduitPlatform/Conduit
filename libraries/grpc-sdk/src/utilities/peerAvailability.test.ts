import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  isPeerAvailable,
  ListedModule,
  planModuleListUpdate,
  PeerClientAddress,
} from './peerAvailability.js';

const client = (closed: boolean, active: boolean) => ({ closed, active });

describe('isPeerAvailable', () => {
  it('needs a client', () => {
    assert.equal(isPeerAvailable(undefined, true), false);
  });

  it('is false for a closed client even when core says serving', () => {
    assert.equal(isPeerAvailable(client(true, true), true), false);
  });

  it('follows core when it reported, whatever the channel state', () => {
    assert.equal(isPeerAvailable(client(false, true), false), false);
    assert.equal(isPeerAvailable(client(false, false), true), true);
  });

  it('falls back to the channel state when core never reported', () => {
    assert.equal(isPeerAvailable(client(false, true), undefined), true);
    assert.equal(isPeerAvailable(client(false, false), undefined), false);
  });

  it('does not read the channel state when core reported', () => {
    let reads = 0;
    const c = {
      closed: false,
      get active() {
        reads++;
        return true;
      },
    };
    isPeerAvailable(c, true);
    assert.equal(reads, 0);
    isPeerAvailable(c, undefined);
    assert.equal(reads, 1);
  });
});

describe('planModuleListUpdate', () => {
  const listed = (moduleName: string, serving: boolean, url = `${moduleName}:5000`) =>
    ({ moduleName, serving, url }) as ListedModule;
  const plan = (
    list: ListedModule[],
    clients: Record<string, PeerClientAddress | undefined> = {},
    flags: [string, boolean][] = [],
    self = 'me',
  ) =>
    planModuleListUpdate({
      list,
      self,
      ignore: new Set(['email']),
      clients,
      flags: new Map(flags),
      resolveUrl: u => u,
    });
  const open = (serviceUrl: string): PeerClientAddress => ({ closed: false, serviceUrl });

  it('creates a client for a new serving module and announces it', () => {
    assert.deepEqual(plan([listed('storage', true)]), [
      { name: 'storage', serving: true, connectUrl: 'storage:5000', emit: true },
    ]);
  });

  it('skips the module itself', () => {
    assert.deepEqual(plan([listed('me', true)]), []);
    assert.deepEqual(plan([], { me: open('me:5000') }), []);
  });

  it('is quiet for an unchanged serving module', () => {
    const [a] = plan([listed('storage', true)], { storage: open('storage:5000') }, [
      ['storage', true],
    ]);
    assert.equal(a.emit, false);
  });

  it('moves a client whose module registered elsewhere', () => {
    const [a] = plan(
      [listed('storage', true, 'new:5000')],
      { storage: open('old:5000') },
      [['storage', true]],
    );
    assert.equal(a.connectUrl, 'new:5000');
    assert.equal(a.emit, true);
  });

  it('reopens a closed client of a serving module', () => {
    const [a] = plan(
      [listed('storage', true)],
      { storage: { closed: true, serviceUrl: 'storage:5000' } },
      [['storage', true]],
    );
    assert.equal(a.connectUrl, 'storage:5000');
    assert.equal(a.emit, true);
  });

  it('records a non-serving module without touching its client', () => {
    const actions = plan([listed('storage', false)], { storage: open('storage:5000') }, [
      ['storage', true],
    ]);
    assert.deepEqual(actions, [{ name: 'storage', serving: false, emit: true }]);
    assert.equal(actions[0].connectUrl, undefined);
  });

  it('does not repeat a non-serving report, nor announce one without a client', () => {
    assert.equal(
      plan([listed('storage', false)], { storage: open('x') }, [['storage', false]])[0]
        .emit,
      false,
    );
    assert.equal(plan([listed('storage', false)])[0].emit, false);
  });

  it('marks a client missing from the list as not serving, once, keeping the client', () => {
    const clients = { chat: open('chat:5000'), email: open('e:5000') };
    assert.deepEqual(plan([], clients, [['chat', true]]), [
      { name: 'chat', serving: false, emit: true },
    ]);
    assert.deepEqual(plan([], clients, [['chat', false]]), [
      { name: 'chat', serving: false, emit: false },
    ]);
    assert.equal(plan([], { chat: open('chat:5000') })[0].emit, true);
  });

  it('never plans a close', () => {
    const actions = plan(
      [listed('a', false), listed('b', true)],
      { a: open('a:5000'), c: open('c:5000') },
      [['a', true]],
    );
    for (const a of actions) {
      assert.equal(
        Object.keys(a).some(k => /close/i.test(k)),
        false,
      );
    }
  });
});

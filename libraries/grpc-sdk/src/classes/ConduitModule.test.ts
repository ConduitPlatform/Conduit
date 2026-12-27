import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { connectivityState } from '@grpc/grpc-js';
import { ConduitModuleDefinition } from '../protoUtils/index.js';
import { ConduitModule } from './ConduitModule.js';

function create(url = 'localhost:1') {
  const module = new ConduitModule('test', 'svc', url);
  module.initializeClient(ConduitModuleDefinition);
  return module;
}

describe('ConduitModule connection lifecycle', () => {
  it('is open after initialization and closed after closeConnection', () => {
    const module = create();
    assert.equal(module.closed, false);
    module.closeConnection();
    assert.equal(module.closed, true);
    assert.equal(module.active, false);
  });

  it('retries a stopped module every few seconds, not after up to two minutes', () => {
    const module = create();
    const { options } = (module as any).channel.internalChannel;
    assert.equal(options['grpc.max_reconnect_backoff_ms'], 5000);
    module.closeConnection();
  });

  it('shuts the underlying channel down and does not let the monitor revive it', async () => {
    const module = create();
    const channel = (module as any).channel;
    module.closeConnection();
    assert.equal(channel.getConnectivityState(false), connectivityState.SHUTDOWN);
    // the monitor loop is woken by close(); it must not touch the closed channel
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(channel.getConnectivityState(true), connectivityState.SHUTDOWN);
    assert.equal(module.closed, true);
    module.closeConnection();
  });

  it('openConnection recreates the clients on a new channel', () => {
    const module = create();
    const before = module.client;
    module.closeConnection();
    module.openConnection();
    assert.equal(module.closed, false);
    assert.notEqual(module.client, before);
    module.closeConnection();
  });

  it('openConnection can switch to a new address when reopening', () => {
    const module = create('localhost:1');
    module.closeConnection();
    module.openConnection('localhost:2');
    assert.equal((module as any).channel.getTarget(), 'dns:localhost:2');
    module.closeConnection();
  });

  it('keeps a live channel (and its address) untouched', () => {
    const module = create('localhost:1');
    const channel = (module as any).channel;
    module.openConnection('localhost:2');
    assert.equal((module as any).channel, channel);
    assert.equal(channel.getTarget(), 'dns:localhost:1');
    module.closeConnection();
  });

  it('exposes the address it was last opened with', () => {
    const module = create('localhost:1');
    assert.equal(module.serviceUrl, 'localhost:1');
    module.closeConnection();
    module.openConnection('localhost:2');
    assert.equal(module.serviceUrl, 'localhost:2');
    module.closeConnection();
  });
});

describe('ConduitModule.reconnectIfStale', () => {
  it('leaves a live client at the same address untouched', () => {
    const module = create('localhost:1');
    const channel = (module as any).channel;
    assert.equal(module.reconnectIfStale('localhost:1'), false);
    assert.equal((module as any).channel, channel);
    module.closeConnection();
  });

  it('moves a live client to a changed address', () => {
    const module = create('localhost:1');
    const channel = (module as any).channel;
    assert.equal(module.reconnectIfStale('localhost:2'), true);
    assert.notEqual((module as any).channel, channel);
    assert.equal((module as any).channel.getTarget(), 'dns:localhost:2');
    assert.equal(module.serviceUrl, 'localhost:2');
    module.closeConnection();
  });

  it('reopens a closed client, at the new address when it moved', () => {
    const module = create('localhost:1');
    module.closeConnection();
    assert.equal(module.reconnectIfStale('localhost:1'), true);
    assert.equal(module.closed, false);
    assert.equal(module.serviceUrl, 'localhost:1');
    module.closeConnection();
    assert.equal(module.reconnectIfStale('localhost:2'), true);
    assert.equal((module as any).channel.getTarget(), 'dns:localhost:2');
    module.closeConnection();
  });

  it('does nothing when not allowed', () => {
    const module = create('localhost:1');
    module.closeConnection();
    assert.equal(module.reconnectIfStale('localhost:2', false), false);
    assert.equal(module.closed, true);
    assert.equal(module.serviceUrl, 'localhost:1');
    const live = create('localhost:1');
    const channel = (live as any).channel;
    assert.equal(live.reconnectIfStale('localhost:2', false), false);
    assert.equal((live as any).channel, channel);
    live.closeConnection();
  });
});

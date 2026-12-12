import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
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

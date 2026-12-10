import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Metadata } from '@grpc/grpc-js';
import { callerModuleName } from './productionSecurity.js';

describe('callerModuleName', () => {
  it('returns the module-name metadata value', () => {
    const metadata = new Metadata();
    metadata.set('module-name', 'database');
    assert.equal(callerModuleName(metadata), 'database');
  });

  it('returns undefined when module-name is absent', () => {
    assert.equal(callerModuleName(new Metadata()), undefined);
    assert.equal(callerModuleName(undefined), undefined);
  });
});

import { describe, expect, it } from '@jest/globals';
import {
  isStaleSchemaSync,
  shouldApplyIncomingSchema,
  shouldPublishSchema,
} from '../schemaPublishing.js';

describe('shouldPublishSchema', () => {
  it('publishes by default (unchanged behaviour)', () => {
    expect(shouldPublishSchema({ instanceSync: false })).toBe(true);
    expect(shouldPublishSchema({ instanceSync: false, publish: true })).toBe(true);
  });
  it('does not publish when asked not to (system schemas)', () => {
    expect(shouldPublishSchema({ instanceSync: false, publish: false })).toBe(false);
  });
  it('never republishes a schema received from a peer', () => {
    expect(shouldPublishSchema({ instanceSync: true })).toBe(false);
    expect(shouldPublishSchema({ instanceSync: true, publish: true })).toBe(false);
  });
});

describe('shouldApplyIncomingSchema', () => {
  const system = new Set(['_DeclaredSchema', 'Views']);
  it('ignores system schemas', () => {
    expect(shouldApplyIncomingSchema('Views', system)).toBe(false);
    expect(shouldApplyIncomingSchema('_DeclaredSchema', system)).toBe(false);
  });
  it('applies other schemas', () => {
    expect(shouldApplyIncomingSchema('Users', system)).toBe(true);
  });
});

describe('isStaleSchemaSync', () => {
  it('a create is stale once the declared schema is gone', () => {
    expect(isStaleSchemaSync('create', false)).toBe(true);
    expect(isStaleSchemaSync('create', true)).toBe(false);
  });
  it('a delete is stale once the schema is declared again', () => {
    expect(isStaleSchemaSync('delete', true)).toBe(true);
    expect(isStaleSchemaSync('delete', false)).toBe(false);
  });
  it('applies the message when the state could not be looked up', () => {
    expect(isStaleSchemaSync('create', undefined)).toBe(false);
    expect(isStaleSchemaSync('delete', undefined)).toBe(false);
  });
});

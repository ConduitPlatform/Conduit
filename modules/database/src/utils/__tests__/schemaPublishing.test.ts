import { describe, expect, it } from '@jest/globals';
import { shouldApplyIncomingSchema, shouldPublishSchema } from '../schemaPublishing.js';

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

import { describe, expect, it } from '@jest/globals';
import {
  isStaleSchemaSync,
  reconcilePeerSchema,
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

describe('reconcilePeerSchema', () => {
  const message = { name: 'T', fields: { a: 1 }, ownerModule: 'm' };
  it('keeps the message when the row matches or is absent', () => {
    expect(reconcilePeerSchema(message, null)).toBe(message);
    expect(reconcilePeerSchema(message, undefined)).toBe(message);
  });
  it('prefers the row when only an extension changed (fields are the same)', () => {
    const out = reconcilePeerSchema(
      { ...message, compiledFields: { a: 1 }, extensions: [] },
      { fields: { a: 1 }, compiledFields: { a: 1, ext: 2 }, extensions: [{ n: 1 }] },
    );
    expect(out.compiledFields).toEqual({ a: 1, ext: 2 });
    expect((out as any).extensions).toEqual([{ n: 1 }]);
  });
  it('compiles the stored definition when a newer version is stored', () => {
    const out = reconcilePeerSchema(message, {
      fields: { a: 1, b: 2 },
      compiledFields: { a: 1, b: 2 },
      modelOptions: { x: 1 },
      ownerModule: 'm',
      extensions: null,
    });
    expect(out).toEqual({
      name: 'T',
      fields: { a: 1, b: 2 },
      compiledFields: { a: 1, b: 2 },
      modelOptions: { x: 1 },
      ownerModule: 'm',
    });
  });
});

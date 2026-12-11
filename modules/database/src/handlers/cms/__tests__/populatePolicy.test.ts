import { describe, expect, it } from '@jest/globals';
import {
  assertPopulateAllowed,
  PopulatePolicyContext,
  PopulateSchemaInfo,
} from '../populatePolicy.js';

const cms = (read: { enabled: boolean; authenticated?: boolean }, authz = false) => ({
  conduit: {
    cms: { enabled: true, crudOperations: { read } },
    authorization: { enabled: authz },
  },
});

const schemas: Record<string, PopulateSchemaInfo> = {
  Post: {
    name: 'Post',
    ownerModule: 'database',
    fields: {
      title: { type: 'String' },
      author: { type: 'Relation', model: 'User' },
      category: { type: 'Relation', model: 'Category' },
      tags: [{ type: 'Relation', model: 'Tag' }],
      secretNote: { type: 'Relation', model: 'Note' },
      guarded: { type: 'Relation', model: 'Guarded' },
      hidden: { type: 'Relation', model: 'Hidden' },
      meta: { owner: { type: 'Relation', model: 'Category' }, label: { type: 'String' } },
    },
    modelOptions: cms({ enabled: true }),
  },
  User: { name: 'User', ownerModule: 'authentication', fields: { email: 'String' } },
  Category: {
    name: 'Category',
    ownerModule: 'database',
    fields: { name: 'String', parent: { type: 'Relation', model: 'User' } },
    modelOptions: cms({ enabled: true }),
  },
  Tag: {
    name: 'Tag',
    ownerModule: 'database',
    fields: { name: 'String' },
    modelOptions: cms({ enabled: true, authenticated: true }),
  },
  Note: {
    name: 'Note',
    ownerModule: 'database',
    fields: { text: 'String' },
    modelOptions: cms({ enabled: true }, true),
  },
  Guarded: {
    name: 'Guarded',
    ownerModule: 'database',
    fields: { text: 'String' },
    modelOptions: cms({ enabled: false }),
  },
  Hidden: {
    name: 'Hidden',
    ownerModule: 'database',
    fields: { text: 'String' },
  },
};

function ctx(overrides: Partial<PopulatePolicyContext> = {}): PopulatePolicyContext {
  return {
    resolveSchema: name => schemas[name],
    allowedModuleSchemas: [],
    authenticated: false,
    ...overrides,
  };
}

const run = (populate: string[], overrides?: Partial<PopulatePolicyContext>) =>
  assertPopulateAllowed(populate, schemas.Post, ctx(overrides));

describe('populatePolicy', () => {
  it('allows nothing-to-populate requests', () => {
    expect(() => run([])).not.toThrow();
    expect(() => assertPopulateAllowed(undefined, schemas.Post, ctx())).not.toThrow();
  });

  it('allows relations to database-owned schemas with CMS read enabled', () => {
    expect(() => run(['category'])).not.toThrow();
  });

  it('denies module-owned targets unless allow-listed', () => {
    expect(() => run(['author'])).toThrow();
    expect(() => run(['author'], { allowedModuleSchemas: ['User'] })).not.toThrow();
  });

  it('requires an authenticated user when the target read requires one', () => {
    expect(() => run(['tags'])).toThrow();
    expect(() => run(['tags'], { authenticated: true })).not.toThrow();
  });

  it('denies targets with authorization enabled, read disabled or no CMS options', () => {
    expect(() => run(['secretNote'], { authenticated: true })).toThrow();
    expect(() => run(['guarded'], { authenticated: true })).toThrow();
    expect(() => run(['hidden'], { authenticated: true })).toThrow();
  });

  it('checks every hop of a nested path', () => {
    expect(() => run(['category.parent'])).toThrow();
    expect(() =>
      run(['category.parent'], { allowedModuleSchemas: ['User'] }),
    ).not.toThrow();
  });

  it('resolves relations inside nested objects', () => {
    expect(() => run(['meta.owner'])).not.toThrow();
    expect(() => run(['meta.label'])).toThrow();
  });

  it('rejects unknown, non-relation and empty paths', () => {
    expect(() => run(['nope'])).toThrow();
    expect(() => run(['title'])).toThrow();
    expect(() => run([' '])).toThrow();
    expect(() => run(['category.nope'])).toThrow();
  });
});

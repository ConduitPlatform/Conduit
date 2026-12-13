import { describe, expect, it } from '@jest/globals';
import { mayStoreOverDeclaredSchema } from '../schemaOwnership.js';

describe('mayStoreOverDeclaredSchema', () => {
  it('allows a schema nobody declared', () => {
    expect(mayStoreOverDeclaredSchema(null, 'database')).toBe(true);
    expect(mayStoreOverDeclaredSchema(undefined, 'database')).toBe(true);
  });

  it('allows the owner, e.g. two replicas of one module', () => {
    expect(mayStoreOverDeclaredSchema({ ownerModule: 'chat' }, 'chat')).toBe(true);
  });

  it('rejects another module', () => {
    expect(
      mayStoreOverDeclaredSchema({ ownerModule: 'authentication' }, 'database'),
    ).toBe(false);
  });

  it('rejects when the declared schema has a parent, even for the same owner', () => {
    expect(
      mayStoreOverDeclaredSchema({ ownerModule: 'chat', parentSchema: 'P' }, 'chat'),
    ).toBe(false);
  });

  it('allows communications to claim a legacy schema, only from those modules', () => {
    for (const legacy of ['email', 'sms', 'pushNotifications']) {
      expect(mayStoreOverDeclaredSchema({ ownerModule: legacy }, 'communications')).toBe(
        true,
      );
    }
    expect(mayStoreOverDeclaredSchema({ ownerModule: 'chat' }, 'communications')).toBe(
      false,
    );
    expect(mayStoreOverDeclaredSchema({ ownerModule: 'email' }, 'chat')).toBe(false);
  });
});

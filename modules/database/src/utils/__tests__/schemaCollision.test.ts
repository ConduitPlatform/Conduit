import { describe, expect, it } from '@jest/globals';
import { findSchemaCollision } from '../schemaCollision.js';

const collection = (s: { name: string; collectionName?: string }) =>
  s.collectionName || `${s.name.toLowerCase()}s`;

const registered = [
  { name: 'User', ownerModule: 'authentication' },
  { name: 'Orders', ownerModule: 'database', collectionName: 'shop_orders' },
];

describe('schema collision helper', () => {
  it('reports a case-insensitive name clash', () => {
    expect(findSchemaCollision({ name: 'user' }, registered, collection)).toEqual({
      reason: 'name',
      with: 'User',
    });
  });

  it('reports a case-insensitive collection clash', () => {
    expect(
      findSchemaCollision(
        { name: 'Archive', collectionName: 'USERS' },
        registered,
        collection,
      ),
    ).toEqual({ reason: 'collection', with: 'User' });
    expect(
      findSchemaCollision(
        { name: 'Other', collectionName: 'Shop_Orders' },
        registered,
        collection,
      ),
    ).toEqual({ reason: 'collection', with: 'Orders' });
  });

  it('returns undefined when nothing clashes', () => {
    expect(findSchemaCollision({ name: 'Post' }, registered, collection)).toBeUndefined();
  });

  it('can skip schemas by owner', () => {
    expect(
      findSchemaCollision({ name: 'user' }, registered, collection, {
        ignoreOwner: owner => owner === 'authentication',
      }),
    ).toBeUndefined();
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import { hasConduitCode } from './common.logic.js';
import {
  assertModuleUserData,
  assertUserData,
  DEFAULT_PROTECTED_USER_FIELDS,
  hasOperatorKey,
  pickUserExtensionData,
} from './userData.logic.js';

const baseFields = [
  'email',
  'isVerified',
  'hasTwoFA',
  'phoneNumber',
  'homeRealm',
  'active',
  'hashedPassword',
];

const isUserDataInvalid = (err: unknown) =>
  err instanceof ModuleError && hasConduitCode(err, errors.USER_DATA_INVALID);

const rejects = (userData: unknown) =>
  assert.throws(() => assertUserData(userData, baseFields), isUserDataInvalid);

describe('hasOperatorKey', () => {
  it('finds operator and dotted keys at any depth', () => {
    assert.equal(hasOperatorKey({ $set: { a: 1 } }), true);
    assert.equal(hasOperatorKey({ a: { $unset: '' } }), true);
    assert.equal(hasOperatorKey({ 'a.b': 1 }), true);
    assert.equal(hasOperatorKey({ a: { 'b.c': 1 } }), true);
    assert.equal(hasOperatorKey([{ $gt: 1 }]), true);
    assert.equal(hasOperatorKey({ a: [[{ $gt: 1 }]] }), true);
  });

  it('is false for plain values and plain keys', () => {
    assert.equal(hasOperatorKey({ a: { b: [1, { c: 'd' }] } }), false);
    assert.equal(hasOperatorKey(['$x', 'a.b']), false);
    assert.equal(hasOperatorKey({ a: '$set' }), false);
    assert.equal(hasOperatorKey(null), false);
    assert.equal(hasOperatorKey('x'), false);
  });
});

describe('assertUserData', () => {
  it('rejects operator keys at the top level and nested', () => {
    rejects({ $set: { a: 1 } });
    rejects({ profile: { $set: { x: 1 } } });
    rejects({ $unset: { a: '' } });
    rejects({ profile: { $unset: { x: '' } } });
  });

  it('rejects dotted keys at the top level and nested', () => {
    rejects({ 'profile.name': 'x' });
    rejects({ profile: { 'a.b': 1 } });
  });

  it('rejects operators inside arrays', () => {
    rejects({ tags: [{ $set: { a: 1 } }] });
    rejects({ items: [{ ok: 1 }, { nested: { $inc: 1 } }] });
    rejects({ matrix: [[{ 'a.b': 1 }]] });
  });

  it('rejects base User fields', () => {
    for (const field of baseFields) rejects({ [field]: 'x' });
    rejects({ nickname: 'x', active: false });
  });

  it('rejects non-object input', () => {
    rejects([]);
    rejects([{ nickname: 'x' }]);
    rejects('x');
    rejects(null);
  });

  it('accepts extension fields with nested objects and arrays', () => {
    assert.doesNotThrow(() =>
      assertUserData(
        {
          nickname: 'x',
          profile: { address: { city: 'Athens' }, tags: ['a', 'b'] },
          items: [{ name: 'a' }, [{ name: 'b' }]],
        },
        baseFields,
      ),
    );
    assert.doesNotThrow(() => assertUserData({}, baseFields));
  });
});

describe('pickUserExtensionData', () => {
  it('drops base fields', () => {
    assert.deepEqual(
      pickUserExtensionData(
        { email: 'a@b.c', isVerified: true, nickname: 'x' },
        baseFields,
      ),
      { nickname: 'x' },
    );
  });

  it('drops operator and dotted keys', () => {
    assert.deepEqual(
      pickUserExtensionData(
        { $set: { a: 'x' }, 'profile.name': 'y', nickname: 'x' },
        baseFields,
      ),
      { nickname: 'x' },
    );
  });

  it('drops values containing nested operator keys', () => {
    assert.deepEqual(
      pickUserExtensionData(
        { profile: { $set: { a: 1 } }, items: [{ 'a.b': 1 }], nickname: 'x' },
        baseFields,
      ),
      { nickname: 'x' },
    );
  });

  it('keeps extension fields unchanged', () => {
    const profile = { address: { city: 'Athens' }, tags: ['a', { b: 1 }] };
    const picked = pickUserExtensionData({ profile, count: 0, flag: null }, baseFields);
    assert.deepEqual(picked, { profile, count: 0, flag: null });
    assert.equal(picked.profile, profile);
  });

  it('is empty when only base fields are given', () => {
    assert.deepEqual(
      pickUserExtensionData(
        { email: 'a@b.c', active: true, isVerified: true },
        baseFields,
      ),
      {},
    );
  });
});

describe('protected extension fields', () => {
  it('rejects the default protected fields', () => {
    for (const field of DEFAULT_PROTECTED_USER_FIELDS) rejects({ [field]: 'x' });
    rejects({ nickname: 'x', role: 'admin' });
  });

  it('rejects the configured protected fields instead of the defaults', () => {
    assert.throws(
      () => assertUserData({ tier: 'gold' }, baseFields, ['tier']),
      isUserDataInvalid,
    );
    assert.doesNotThrow(() => assertUserData({ role: 'x' }, baseFields, ['tier']));
  });

  it('does not pick protected fields', () => {
    assert.deepEqual(
      pickUserExtensionData({ role: 'admin', plan: 'pro', nickname: 'x' }, baseFields),
      { nickname: 'x' },
    );
    assert.deepEqual(
      pickUserExtensionData({ tier: 'gold', role: 'x' }, baseFields, ['tier']),
      { role: 'x' },
    );
  });
});

describe('module user data', () => {
  const moduleRejects = (userData: unknown) =>
    assert.throws(() => assertModuleUserData(userData, baseFields), isUserDataInvalid);

  it('accepts protected fields', () => {
    for (const field of DEFAULT_PROTECTED_USER_FIELDS) {
      assert.doesNotThrow(() => assertModuleUserData({ [field]: 'x' }, baseFields));
    }
    assert.doesNotThrow(() =>
      assertModuleUserData({ role: 'parent', firstName: 'A' }, baseFields),
    );
  });

  it('still rejects base fields, operators and dotted keys', () => {
    moduleRejects({ role: 'parent', isVerified: true });
    moduleRejects({ hashedPassword: 'x' });
    moduleRejects({ role: { $ne: null } });
    moduleRejects({ 'student.parent': 'x' });
    moduleRejects('role');
  });
});

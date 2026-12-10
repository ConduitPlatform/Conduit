import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ensureInitialAdmin,
  flagDefaultAdminPassword,
  generateInitialAdminPassword,
  initialAdminCredentialsBanner,
  shouldSeedInitialAdmin,
} from '../src/admin/utils/initialAdmin.ts';

function recordingLogger() {
  const info: string[] = [];
  const warn: string[] = [];
  return {
    info,
    warn,
    logger: {
      info: (message: string) => info.push(message),
      warn: (message: string) => warn.push(message),
    },
  };
}

describe('initial admin password', () => {
  it('is random, 32 url-safe characters', () => {
    const first = generateInitialAdminPassword();
    assert.match(first, /^[A-Za-z0-9_-]{32}$/);
    assert.notEqual(first, generateInitialAdminPassword());
  });

  it('is printed in a banner with the username', () => {
    const banner = initialAdminCredentialsBanner('secret-pw');
    assert.match(banner, /Initial admin user created\./);
    assert.match(banner, /\n {2}Username: admin\n/);
    assert.match(banner, /\n {2}Password: secret-pw\n/);
    assert.match(banner, /You will be asked to change this password on first login\./);
  });

  it('is only seeded into an empty admin collection', () => {
    assert.equal(shouldSeedInitialAdmin(0), true);
    assert.equal(shouldSeedInitialAdmin(1), false);
  });
});

describe('ensureInitialAdmin', () => {
  it('creates a flagged super admin and logs its password once', async () => {
    const created: Record<string, unknown>[] = [];
    const log = recordingLogger();
    const result = await ensureInitialAdmin({
      countAdmins: async () => 0,
      hashPassword: async password => `hashed:${password}`,
      createAdmin: async admin => created.push(admin),
      logger: log.logger,
    });

    assert.equal(result, true);
    assert.equal(created.length, 1);
    const [admin] = created;
    assert.equal(admin.username, 'admin');
    assert.equal(admin.isSuperAdmin, true);
    assert.equal(admin.passwordChangeRequired, true);
    const password = String(admin.password).replace('hashed:', '');
    assert.notEqual(password, 'admin');
    assert.equal(password.length, 32);
    assert.equal(log.info.length, 1);
    assert.ok(log.info[0].includes(`Password: ${password}`));
    assert.equal(log.warn.length, 0);
  });

  it('creates nothing when an admin exists', async () => {
    const log = recordingLogger();
    const result = await ensureInitialAdmin({
      countAdmins: async () => 2,
      hashPassword: async () => assert.fail('must not hash'),
      createAdmin: async () => assert.fail('must not create'),
      logger: log.logger,
    });
    assert.equal(result, false);
    assert.deepEqual(log.info, []);
  });
});

describe('flagDefaultAdminPassword', () => {
  const defaultAdmin = { _id: 'a1', password: 'hash-of-admin' };
  const compareWithAdmin = async (password: string, hashed: string) =>
    password === 'admin' && hashed === 'hash-of-admin';

  it('flags the admin that still uses the default password', async () => {
    const flagged: string[] = [];
    const log = recordingLogger();
    const result = await flagDefaultAdminPassword({
      findDefaultAdmin: async () => defaultAdmin,
      comparePasswords: compareWithAdmin,
      requirePasswordChange: async id => flagged.push(id),
      logger: log.logger,
    });
    assert.equal(result, true);
    assert.deepEqual(flagged, ['a1']);
    assert.equal(log.warn.length, 1);
    assert.match(log.warn[0], /default password/);
    assert.deepEqual(log.info, []);
  });

  it('skips the comparison when the admin is already flagged', async () => {
    const result = await flagDefaultAdminPassword({
      findDefaultAdmin: async () => ({ ...defaultAdmin, passwordChangeRequired: true }),
      comparePasswords: async () => assert.fail('must not compare'),
      requirePasswordChange: async () => assert.fail('must not update'),
      logger: recordingLogger().logger,
    });
    assert.equal(result, false);
  });

  it('leaves an admin with a changed password untouched', async () => {
    const log = recordingLogger();
    const result = await flagDefaultAdminPassword({
      findDefaultAdmin: async () => ({ _id: 'a1', password: 'hash-of-other' }),
      comparePasswords: compareWithAdmin,
      requirePasswordChange: async () => assert.fail('must not update'),
      logger: log.logger,
    });
    assert.equal(result, false);
    assert.deepEqual(log.warn, []);
  });

  it('does nothing without an admin named admin', async () => {
    const result = await flagDefaultAdminPassword({
      findDefaultAdmin: async () => null,
      comparePasswords: async () => assert.fail('must not compare'),
      requirePasswordChange: async () => assert.fail('must not update'),
      logger: recordingLogger().logger,
    });
    assert.equal(result, false);
  });
});

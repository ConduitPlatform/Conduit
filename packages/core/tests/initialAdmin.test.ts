import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  ensureInitialAdmin,
  resolveBootstrapPassword,
  rotateDefaultAdminPassword,
  generateInitialAdminPassword,
  initialAdminCredentialsBanner,
  shouldSeedInitialAdmin,
} from '../src/admin/utils/initialAdmin.ts';

function recordingLogger() {
  const warn: string[] = [];
  return { warn, logger: { warn: (message: string) => warn.push(message) } };
}

afterEach(() => {
  delete process.env.INITIAL_ADMIN_PASSWORD;
});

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

describe('bootstrap password source', () => {
  it('generates a password when INITIAL_ADMIN_PASSWORD is unset', () => {
    const result = resolveBootstrapPassword({});
    assert.equal(result.generated, true);
    assert.equal(result.password.length, 32);
  });

  it('uses INITIAL_ADMIN_PASSWORD when set', () => {
    const result = resolveBootstrapPassword({
      INITIAL_ADMIN_PASSWORD: 'a-long-enough-pw',
    });
    assert.deepEqual(result, { password: 'a-long-enough-pw', generated: false });
  });

  it('rejects a configured password shorter than 12 characters', () => {
    assert.throws(
      () => resolveBootstrapPassword({ INITIAL_ADMIN_PASSWORD: 'short-pw' }),
      /at least 12 characters/,
    );
  });
});

describe('ensureInitialAdmin', () => {
  it('creates a flagged super admin and prints its password once', async () => {
    const created: Record<string, unknown>[] = [];
    const out: string[] = [];
    const result = await ensureInitialAdmin({
      countAdmins: async () => 0,
      hashPassword: async password => `hashed:${password}`,
      createAdmin: async admin => created.push(admin),
      output: text => out.push(text),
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
    assert.equal(out.length, 1);
    assert.ok(out[0].includes(`Password: ${password}`));
  });

  it('uses the configured password without printing it', async () => {
    const created: Record<string, unknown>[] = [];
    const out: string[] = [];
    process.env.INITIAL_ADMIN_PASSWORD = 'configured-password-1';
    await ensureInitialAdmin({
      countAdmins: async () => 0,
      hashPassword: async password => `hashed:${password}`,
      createAdmin: async admin => created.push(admin),
      output: text => out.push(text),
    });
    assert.equal(created[0].password, 'hashed:configured-password-1');
    assert.ok(!out[0].includes('configured-password-1'));
    assert.match(out[0], /INITIAL_ADMIN_PASSWORD/);
  });

  it('creates nothing when an admin exists', async () => {
    const result = await ensureInitialAdmin({
      countAdmins: async () => 2,
      hashPassword: async () => assert.fail('must not hash'),
      createAdmin: async () => assert.fail('must not create'),
      output: () => assert.fail('must not print'),
    });
    assert.equal(result, false);
  });
});

describe('rotateDefaultAdminPassword', () => {
  const defaultAdmin = { _id: 'a1', password: 'hash-of-admin' };
  const compareWithAdmin = async (password: string, hashed: string) =>
    password === 'admin' && hashed === 'hash-of-admin';

  it('replaces the legacy password and flags the admin', async () => {
    const updates: {
      id: string;
      expected: string;
      update: Record<string, unknown>;
    }[] = [];
    const log = recordingLogger();
    const out: string[] = [];
    const result = await rotateDefaultAdminPassword({
      findDefaultAdmin: async () => defaultAdmin,
      comparePasswords: compareWithAdmin,
      hashPassword: async password => `hashed:${password}`,
      updateAdmin: async (id, expected, update) => {
        updates.push({ id, expected, update });
        return true;
      },
      output: text => out.push(text),
      logger: log.logger,
    });
    assert.equal(result, true);
    assert.equal(updates.length, 1);
    const { id, expected, update } = updates[0];
    assert.equal(id, 'a1');
    assert.equal(expected, 'hash-of-admin');
    assert.equal(update.passwordChangeRequired, true);
    assert.equal(update.tokenVersion, 1);
    const password = String(update.password).replace('hashed:', '');
    assert.notEqual(password, 'admin');
    assert.ok(out[0].includes(`Password: ${password}`));
    assert.equal(log.warn.length, 1);
    assert.ok(!log.warn[0].includes(password));
  });

  it('prints nothing when another instance replaced the password first', async () => {
    const log = recordingLogger();
    const result = await rotateDefaultAdminPassword({
      findDefaultAdmin: async () => defaultAdmin,
      comparePasswords: compareWithAdmin,
      hashPassword: async password => `hashed:${password}`,
      updateAdmin: async () => false,
      output: () => assert.fail('must not print'),
      logger: log.logger,
    });
    assert.equal(result, false);
    assert.deepEqual(log.warn, []);
  });

  it('rotates even when the admin was already flagged', async () => {
    const updates: string[] = [];
    await rotateDefaultAdminPassword({
      findDefaultAdmin: async () => ({ ...defaultAdmin, passwordChangeRequired: true }),
      comparePasswords: compareWithAdmin,
      hashPassword: async password => password,
      updateAdmin: async id => {
        updates.push(id);
        return true;
      },
      output: () => {},
      logger: recordingLogger().logger,
    });
    assert.deepEqual(updates, ['a1']);
  });

  it('uses the configured password when set', async () => {
    const updates: Record<string, unknown>[] = [];
    const out: string[] = [];
    process.env.INITIAL_ADMIN_PASSWORD = 'configured-password-1';
    await rotateDefaultAdminPassword({
      findDefaultAdmin: async () => defaultAdmin,
      comparePasswords: compareWithAdmin,
      hashPassword: async password => `hashed:${password}`,
      updateAdmin: async (_id, _expected, update) => {
        updates.push(update);
        return true;
      },
      output: text => out.push(text),
      logger: recordingLogger().logger,
    });
    assert.equal(updates[0].password, 'hashed:configured-password-1');
    assert.ok(!out[0].includes('configured-password-1'));
  });

  it('leaves an admin with a changed password untouched', async () => {
    const log = recordingLogger();
    const result = await rotateDefaultAdminPassword({
      findDefaultAdmin: async () => ({ _id: 'a1', password: 'hash-of-other' }),
      comparePasswords: compareWithAdmin,
      hashPassword: async () => assert.fail('must not hash'),
      updateAdmin: async () => assert.fail('must not update'),
      output: () => assert.fail('must not print'),
      logger: log.logger,
    });
    assert.equal(result, false);
    assert.deepEqual(log.warn, []);
  });

  it('does nothing without an admin named admin', async () => {
    const result = await rotateDefaultAdminPassword({
      findDefaultAdmin: async () => null,
      comparePasswords: async () => assert.fail('must not compare'),
      hashPassword: async () => assert.fail('must not hash'),
      updateAdmin: async () => assert.fail('must not update'),
      output: () => assert.fail('must not print'),
      logger: recordingLogger().logger,
    });
    assert.equal(result, false);
  });
});

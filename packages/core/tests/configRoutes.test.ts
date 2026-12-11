import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import './resolveTsSources.ts';

const { assertSuperAdmin } = await import('../src/admin/utils/superAdmin.ts');
const { buildExportConfigs, getConfigSchemas, restoreImportedConfig } =
  await import('../src/admin/utils/exportConfigs.ts');
const { default: AdminConfigRawSchema } = await import('../src/admin/config/index.ts');
const { default: CoreConfigRawSchema } = await import('../src/config/index.ts');

describe('assertSuperAdmin', () => {
  it('allows super admins', () => {
    assert.doesNotThrow(() =>
      assertSuperAdmin({ context: { admin: { isSuperAdmin: true } } }),
    );
  });

  it('rejects other admins and missing context', () => {
    assert.throws(() =>
      assertSuperAdmin({ context: { admin: { isSuperAdmin: false } } }),
    );
    assert.throws(() => assertSuperAdmin({ context: { admin: {} } }));
    assert.throws(() => assertSuperAdmin({ context: {} }));
    assert.throws(() => assertSuperAdmin(undefined));
  });
});

describe('buildExportConfigs', () => {
  const raw = {
    admin: { auth: { tokenSecret: 's3cret', tokenExpirationTime: 100 } },
    authentication: { google: { clientSecret: 'cs', clientId: 'id' } },
    custom: { token: 'flagged', other: 1 },
  };
  const schemas = {
    admin: AdminConfigRawSchema,
    custom: { token: { type: 'String', default: '', sensitive: true } },
  };

  it('redacts secrets by default', () => {
    const out = buildExportConfigs(raw, schemas, false) as any;
    assert.equal(out.admin.auth.tokenSecret, '[REDACTED]');
    assert.equal(out.admin.auth.tokenExpirationTime, 100);
    assert.equal(out.authentication.google.clientSecret, '[REDACTED]');
    assert.equal(out.authentication.google.clientId, 'id');
    assert.equal(out.custom.token, '[REDACTED]');
    assert.equal(raw.admin.auth.tokenSecret, 's3cret');
  });

  it('keeps values when secrets are requested', () => {
    const out = buildExportConfigs(raw, schemas, true) as any;
    assert.equal(out.admin.auth.tokenSecret, 's3cret');
  });
});

describe('restoreImportedConfig', () => {
  const current = { auth: { tokenSecret: 'stored', tokenExpirationTime: 1 } };

  it('restores redacted values from the stored config', () => {
    const out = restoreImportedConfig(
      { auth: { tokenSecret: '[REDACTED]', tokenExpirationTime: 5 } },
      current,
      AdminConfigRawSchema,
    );
    assert.equal(out.auth.tokenSecret, 'stored');
    assert.equal(out.auth.tokenExpirationTime, 5);
  });

  it('rejects placeholders that cannot be restored', () => {
    assert.throws(() =>
      restoreImportedConfig(
        { auth: { tokenSecret: '[REDACTED]' } },
        null,
        AdminConfigRawSchema,
      ),
    );
  });
});

describe('getConfigSchemas', () => {
  const sdkWith = (getState: () => Promise<string | undefined>) =>
    ({ state: { getState } }) as never;

  const builtIn = { core: CoreConfigRawSchema, admin: AdminConfigRawSchema };

  it('collects the schema registered for each module', async () => {
    const state = JSON.stringify({
      modules: [{ name: 'router', configSchema: { a: 1 } }, { name: 'empty' }],
    });
    const schemas = await getConfigSchemas(sdkWith(async () => state));
    assert.deepEqual(schemas, { router: { a: 1 }, ...builtIn });
  });

  it('returns only the built-in schemas when the state cannot be read', async () => {
    const schemas = await getConfigSchemas(
      sdkWith(async () => {
        throw new Error('unavailable');
      }),
    );
    assert.deepEqual(schemas, builtIn);
  });
});

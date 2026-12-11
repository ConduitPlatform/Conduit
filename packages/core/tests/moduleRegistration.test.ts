import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import './resolveTsSources.ts';

const { callerOwnsModule, isValidHealthStatus } =
  await import('../src/service-discovery/registrationChecks.ts');
const { resolveApiTokenExpiry } = await import('../src/admin/utils/apiTokenExpiry.ts');

const callAs = (name: unknown) => ({
  metadata: { get: (key: string) => (key === 'module-name' ? [name] : []) },
});

describe('module registration name binding', () => {
  it('accepts a caller naming itself', () => {
    assert.equal(callerOwnsModule(callAs('chat'), 'chat'), true);
  });

  it('rejects a different module name', () => {
    assert.equal(callerOwnsModule(callAs('chat'), 'database'), false);
  });

  it('rejects a missing or empty caller name', () => {
    for (const name of [undefined, null, '', 42]) {
      assert.equal(callerOwnsModule(callAs(name), 'chat'), false);
    }
    assert.equal(callerOwnsModule({ metadata: { get: () => [] } }, 'chat'), false);
    assert.equal(callerOwnsModule({}, 'chat'), false);
  });

  it('rejects a missing request name', () => {
    assert.equal(callerOwnsModule(callAs('chat'), undefined), false);
  });
});

describe('module health status validation', () => {
  it('accepts the statuses a module may report', () => {
    for (const value of [0, 1, 2]) assert.equal(isValidHealthStatus(value), true);
  });

  it('rejects out of range and non-numeric values', () => {
    for (const value of [-1, 3, 99, 1.5, undefined, null, '1', NaN]) {
      assert.equal(isValidHealthStatus(value), false);
    }
  });
});

describe('API token expiry', () => {
  const now = Date.UTC(2026, 0, 1);
  const day = 24 * 60 * 60 * 1000;

  beforeEach(() => mock.timers.enable({ apis: ['Date'], now }));
  afterEach(() => mock.timers.reset());

  it('defaults to 90 days', () => {
    assert.equal(resolveApiTokenExpiry().getTime(), now + 90 * day);
  });

  it('accepts up to 365 days', () => {
    assert.equal(resolveApiTokenExpiry(365).getTime(), now + 365 * day);
  });

  it('rejects longer, zero and negative values', () => {
    for (const days of [366, 0, -1, Number.NaN]) {
      assert.throws(() => resolveApiTokenExpiry(days), /between 1 and 365/);
    }
  });
});

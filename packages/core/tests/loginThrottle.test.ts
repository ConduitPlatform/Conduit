import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import './resolveTsSources.ts';

const {
  consumeTotp,
  loginFailureKey,
  MAX_ADMIN_TOTP_ATTEMPTS,
  MAX_FAILED_ATTEMPTS,
  registerAttempt,
  twoFaAdminFailureKey,
  twoFaFailureKey,
} = await import('../src/admin/utils/loginThrottle.ts');
type ThrottleStore = import('../src/admin/utils/loginThrottle.ts').ThrottleStore;

function memoryStore() {
  const values = new Map<string, string>();
  const ttls = new Map<string, number>();
  const store: ThrottleStore = {
    incrWithExpiry: async (key, ttl) => {
      const next = Number(values.get(key) ?? 0) + 1;
      values.set(key, String(next));
      if (next === 1 || !ttls.has(key)) ttls.set(key, ttl);
      return next;
    },
    setIfGreater: async (key, value, ttl) => {
      const last = values.get(key);
      if (last !== undefined && value <= Number(last)) return false;
      values.set(key, String(value));
      ttls.set(key, ttl);
      return true;
    },
    del: async key => {
      values.delete(key);
      ttls.delete(key);
    },
  };
  return { store, values, ttls };
}

describe('login attempt counter', () => {
  it('allows five attempts and rejects the sixth', async () => {
    const { store } = memoryStore();
    const key = loginFailureKey('admin', '203.0.113.7');
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) await registerAttempt(store, key);
    await assert.rejects(registerAttempt(store, key), /Too many failed attempts/);
  });

  it('counts concurrent attempts without losing increments', async () => {
    const { store } = memoryStore();
    const key = loginFailureKey('admin', '203.0.113.7');
    const outcomes = await Promise.allSettled(
      Array.from({ length: 12 }, () => registerAttempt(store, key)),
    );
    assert.equal(outcomes.filter(o => o.status === 'fulfilled').length, 5);
    assert.equal(outcomes.filter(o => o.status === 'rejected').length, 7);
  });

  it('sets the expiry window on the first attempt only', async () => {
    const { store, ttls } = memoryStore();
    const key = loginFailureKey('admin');
    await registerAttempt(store, key);
    assert.equal(ttls.get(key), 900);
    ttls.set(key, 123);
    await registerAttempt(store, key);
    assert.equal(ttls.get(key), 123);
  });

  it('is released when the key expires and cleared on success', async () => {
    const { store, values } = memoryStore();
    const key = loginFailureKey('admin');
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) await registerAttempt(store, key);
    values.delete(key); // simulates expiry
    await registerAttempt(store, key);
    for (let i = 1; i < MAX_FAILED_ATTEMPTS; i++) await registerAttempt(store, key);
    await store.del(key);
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) await registerAttempt(store, key);
  });

  it('hashes the username in the key', () => {
    assert.match(loginFailureKey('admin'), /^admin:login:fail:[0-9a-f]{64}$/);
    assert.ok(!loginFailureKey('admin').includes(':admin'));
    assert.notEqual(loginFailureKey('a'), loginFailureKey('b'));
  });

  it('keys on the username and the client address', async () => {
    assert.notEqual(
      loginFailureKey('admin', '1.1.1.1'),
      loginFailureKey('admin', '2.2.2.2'),
    );
    assert.notEqual(loginFailureKey('admin', '1.1.1.1'), loginFailureKey('admin'));
    assert.equal(loginFailureKey('admin', 'unknown'), loginFailureKey('admin'));
    const { store } = memoryStore();
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) {
      await registerAttempt(store, loginFailureKey('admin', '1.1.1.1'));
    }
    await registerAttempt(store, loginFailureKey('admin', '2.2.2.2'));
  });
});

describe('consumeTotp', () => {
  const now = 30_000 * 50;

  it('accepts a valid code once', async () => {
    const { store } = memoryStore();
    await consumeTotp(store, 'a1', { delta: 0 }, now);
    await assert.rejects(
      consumeTotp(store, 'a1', { delta: 0 }, now),
      /Verification unsuccessful/,
    );
  });

  it('rejects the same or an earlier step and accepts a later one', async () => {
    const { store, ttls } = memoryStore();
    await consumeTotp(store, 'a1', { delta: 0 }, now);
    assert.equal(ttls.get('admin:totp:last:a1'), 120);
    await assert.rejects(consumeTotp(store, 'a1', { delta: -1 }, now));
    await consumeTotp(store, 'a1', { delta: 1 }, now);
    await consumeTotp(store, 'a2', { delta: 0 }, now);
  });

  it('counts invalid and replayed codes and locks after five attempts', async () => {
    const { store } = memoryStore();
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) {
      await assert.rejects(
        consumeTotp(store, 'a1', null, now),
        /Verification unsuccessful/,
      );
    }
    await assert.rejects(
      consumeTotp(store, 'a1', { delta: 0 }, now),
      /Too many failed attempts/,
    );
  });

  it('keys code failures on the admin and the client address', async () => {
    const { store } = memoryStore();
    for (let i = 0; i < MAX_FAILED_ATTEMPTS; i++) {
      await assert.rejects(
        consumeTotp(store, 'a1', null, now, '1.1.1.1'),
        /Verification unsuccessful/,
      );
    }
    await assert.rejects(
      consumeTotp(store, 'a1', { delta: 0 }, now, '1.1.1.1'),
      /Too many failed attempts/,
    );
    await consumeTotp(store, 'a1', { delta: 0 }, now, '2.2.2.2');
  });

  it('resets the failure counter after a valid code', async () => {
    const { store, values } = memoryStore();
    await assert.rejects(consumeTotp(store, 'a1', null, now));
    assert.equal(values.get(twoFaFailureKey('a1')), '1');
    await consumeTotp(store, 'a1', { delta: 0 }, now + 30_000);
    assert.equal(values.has(twoFaFailureKey('a1')), false);
  });

  it('caps code checks per admin across rotating client addresses', async () => {
    const { store } = memoryStore();
    for (let i = 0; i < MAX_ADMIN_TOTP_ATTEMPTS; i++) {
      await assert.rejects(
        consumeTotp(store, 'a1', null, now, `10.0.0.${i}`),
        /Verification unsuccessful/,
      );
    }
    await assert.rejects(
      consumeTotp(store, 'a1', { delta: 0 }, now, '10.0.1.1'),
      /Too many failed attempts/,
    );
    await consumeTotp(store, 'a2', { delta: 0 }, now, '10.0.1.1');
  });

  it('clears the per-admin counter together with the per-address one on success', async () => {
    const { store, values } = memoryStore();
    await assert.rejects(consumeTotp(store, 'a1', null, now, '1.1.1.1'));
    assert.equal(values.get(twoFaAdminFailureKey('a1')), '1');
    await consumeTotp(store, 'a1', { delta: 0 }, now + 30_000, '1.1.1.1');
    assert.equal(values.has(twoFaAdminFailureKey('a1')), false);
    assert.equal(values.has(twoFaFailureKey('a1', '1.1.1.1')), false);
  });
});

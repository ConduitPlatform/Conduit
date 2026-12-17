import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getConduitCode } from '@conduitplatform/grpc-sdk';
import {
  buildEffectiveSettings,
  connectionEntriesOf,
  connectionStrategyKey,
  defaultRealmSettings,
  maskRealmSettings,
  realmConnectionEntry,
} from './realm.logic.js';
import { isStrategyEnabled } from '../handlers/realmRequest.logic.js';
import { assertStrategyEnabledForRealm } from '../handlers/realmRequest.js';
import { buildRealmSettingsWrite, sanitizeRealmInput } from '../admin/realm.logic.js';
import {
  buildImportedSettings,
  exportRealmSettings,
  importedConnectionSlugs,
  resolveImportedConnections,
} from './realmExport.logic.js';
import { buildRealmDiscovery, connectionButtons } from '../handlers/realm.logic.js';

const ID_A = 'a'.repeat(24);
const ID_B = 'b'.repeat(24);

function effective(connections: unknown) {
  return buildEffectiveSettings(
    {},
    {
      ...defaultRealmSettings(),
      strategies: { ...defaultRealmSettings().strategies, connections } as never,
    },
  );
}

function codeOf(fn: () => unknown) {
  try {
    fn();
  } catch (e) {
    return getConduitCode(e as never);
  }
  return undefined;
}

describe('connectionEntriesOf', () => {
  it('normalizes stored values', () => {
    assert.deepEqual(connectionEntriesOf(undefined), []);
    assert.deepEqual(connectionEntriesOf(null), []);
    assert.deepEqual(connectionEntriesOf('x'), []);
    assert.deepEqual(
      connectionEntriesOf([
        { connection: ID_A, accountLinking: true },
        { connection: ID_A },
        { connection: ID_B, accountLinking: 'yes' },
        { connection: '' },
        { nothing: 1 },
        null,
      ]),
      [{ connection: ID_A, accountLinking: true }, { connection: ID_B }],
    );
  });

  it('finds the entry of a connection', () => {
    const strategies = { connections: [{ connection: ID_A, accountLinking: false }] };
    assert.deepEqual(realmConnectionEntry(strategies, ID_A), {
      connection: ID_A,
      accountLinking: false,
    });
    assert.equal(realmConnectionEntry(strategies, ID_B), undefined);
    assert.equal(realmConnectionEntry(undefined, ID_A), undefined);
  });
});

describe('realm enforcement', () => {
  it('a realm allows only the connections it lists', () => {
    const settings = effective([{ connection: ID_A }]);
    assert.equal(isStrategyEnabled(settings, connectionStrategyKey(ID_A)), true);
    assert.equal(isStrategyEnabled(settings, connectionStrategyKey(ID_B)), false);
  });

  it('a realm with no list allows none (fail closed)', () => {
    assert.equal(
      isStrategyEnabled(effective(undefined), connectionStrategyKey(ID_A)),
      false,
    );
  });

  it('throws STRATEGY_NOT_AVAILABLE_FOR_REALM for a realm without the connection', () => {
    const ctx = { effective: effective([{ connection: ID_A }]) } as never;
    assert.doesNotThrow(() =>
      assertStrategyEnabledForRealm(ctx, connectionStrategyKey(ID_A)),
    );
    assert.equal(
      codeOf(() => assertStrategyEnabledForRealm(ctx, connectionStrategyKey(ID_B))),
      'STRATEGY_NOT_AVAILABLE_FOR_REALM',
    );
  });

  it('is not checked without a realm (global: available when enabled)', () => {
    assert.doesNotThrow(() =>
      assertStrategyEnabledForRealm(null, connectionStrategyKey(ID_B)),
    );
  });

  it('exposes the entries on the effective settings', () => {
    assert.deepEqual(
      effective([{ connection: ID_A, accountLinking: true }]).strategies.connections,
      [{ connection: ID_A, accountLinking: true }],
    );
    assert.deepEqual(
      buildEffectiveSettings({}, defaultRealmSettings()).strategies.connections,
      [],
    );
  });
});

describe('realm write validation', () => {
  it('accepts a list of connection ids with optional linking overrides', () => {
    const input = sanitizeRealmInput({
      strategies: {
        connections: [{ connection: ID_A, accountLinking: true }, { connection: ID_B }],
      },
    });
    assert.deepEqual(input.strategies?.connections, [
      { connection: ID_A, accountLinking: true },
      { connection: ID_B },
    ]);
  });

  it('rejects malformed lists', () => {
    for (const connections of [
      'x',
      [{ connection: 'not-an-id' }],
      [{ connection: ID_A }, { connection: ID_A }],
      [{ connection: ID_A, accountLinking: 'yes' }],
      [7],
    ]) {
      assert.equal(
        codeOf(() => sanitizeRealmInput({ strategies: { connections } })),
        'REALM_SETTINGS_INVALID',
        JSON.stringify(connections),
      );
    }
  });

  it('replaces the stored list on write and leaves it alone otherwise', () => {
    const base = {
      ...defaultRealmSettings(),
      strategies: {
        ...defaultRealmSettings().strategies,
        connections: [{ connection: ID_A }],
      },
    };
    const replaced = buildRealmSettingsWrite({
      base,
      input: { strategies: { connections: [{ connection: ID_B }] } },
    });
    assert.deepEqual(replaced.settings.strategies.connections, [{ connection: ID_B }]);
    const cleared = buildRealmSettingsWrite({
      base,
      input: { strategies: { connections: [] } },
    });
    assert.deepEqual(cleared.settings.strategies.connections, []);
    const untouched = buildRealmSettingsWrite({
      base,
      input: { strategies: { local: { enabled: true } } },
    });
    assert.deepEqual(untouched.settings.strategies.connections, [{ connection: ID_A }]);
  });

  it('is part of the masked read shape', () => {
    const masked = maskRealmSettings({
      strategies: { oauth: {}, connections: [{ connection: ID_A }] } as never,
    });
    assert.deepEqual(masked.strategies.connections, [{ connection: ID_A }]);
  });
});

describe('export and import', () => {
  const stored = {
    ...defaultRealmSettings(),
    strategies: {
      ...defaultRealmSettings().strategies,
      connections: [
        { connection: ID_A, accountLinking: true },
        { connection: ID_B },
        { connection: 'c'.repeat(24) },
      ],
    },
  };

  it('exports connections by slug and drops ids without a connection', () => {
    const exported = exportRealmSettings(
      stored,
      new Map(),
      new Map([
        [ID_A, 'partner'],
        [ID_B, 'second'],
      ]),
    );
    assert.deepEqual(exported.strategies.connections, [
      { connection: 'partner', accountLinking: true },
      { connection: 'second' },
    ]);
  });

  it('imports slugs as ids and fails on an unknown slug', () => {
    const input = { strategies: { connections: [{ connection: 'partner' }] } };
    assert.deepEqual(importedConnectionSlugs(input), ['partner']);
    const resolved = resolveImportedConnections(input, new Map([['partner', ID_A]]));
    assert.deepEqual(resolved.strategies.connections, [{ connection: ID_A }]);
    assert.equal(
      codeOf(() => resolveImportedConnections(input, new Map())),
      'REALM_SETTINGS_INVALID',
    );
    const built = buildImportedSettings({ input: resolved });
    assert.deepEqual(built.settings.strategies.connections, [{ connection: ID_A }]);
  });

  it('keeps a file without connections free of them', () => {
    assert.deepEqual(importedConnectionSlugs({ strategies: {} }), []);
    assert.deepEqual(
      buildImportedSettings({ input: {} }).settings.strategies.connections,
      [],
    );
  });
});

describe('realm discovery', () => {
  const connections = [
    { _id: ID_A, slug: 'partner', displayName: 'Partner', icon: 'logo', enabled: true },
    { _id: ID_B, slug: 'off', displayName: 'Off', enabled: false },
  ];

  it('lists the enabled allowed connections in the realm order', () => {
    assert.deepEqual(
      connectionButtons(
        [{ connection: ID_B }, { connection: ID_A }, { connection: 'gone' }],
        connections,
      ),
      [{ slug: 'partner', displayName: 'Partner', icon: 'logo' }],
    );
  });

  it('is part of the realm discovery output', () => {
    const discovery = buildRealmDiscovery(
      { name: 'Acme', realm: { enabled: true, slug: 'acme' } },
      effective([{ connection: ID_A }]),
      connectionButtons([{ connection: ID_A }], connections),
    );
    assert.deepEqual(discovery.connections, [
      { slug: 'partner', displayName: 'Partner', icon: 'logo' },
    ]);
    assert.deepEqual(
      buildRealmDiscovery({ name: 'Acme' }, effective([])).connections,
      [],
    );
  });
});

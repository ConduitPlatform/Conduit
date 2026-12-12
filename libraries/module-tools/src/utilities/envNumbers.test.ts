import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { connectionAgeOptions, parseNonNegativeIntEnv } from './envNumbers.ts';

describe('parseNonNegativeIntEnv', () => {
  it('parses integers and falls back on anything else', () => {
    assert.equal(parseNonNegativeIntEnv('1500', 7), 1500);
    assert.equal(parseNonNegativeIntEnv(' 20 ', 7), 20);
    assert.equal(parseNonNegativeIntEnv('0', 7), 0);
    for (const bad of [undefined, '', 'abc', '-1', '1.5', '10s', 'NaN', '1e3']) {
      assert.equal(parseNonNegativeIntEnv(bad, 7), 7, String(bad));
    }
  });

  it('clamps to the timer maximum', () => {
    assert.equal(parseNonNegativeIntEnv('99999999999', 7), 2_147_483_646);
    assert.equal(parseNonNegativeIntEnv('99999999999999999999999', 7), 7);
  });
});

describe('connectionAgeOptions', () => {
  it('defaults to 5 minutes with a 90s grace', () => {
    assert.deepEqual(connectionAgeOptions({}), {
      'grpc.max_connection_age_ms': 300000,
      'grpc.max_connection_age_grace_ms': 90000,
    });
  });

  it('honours the env vars', () => {
    assert.deepEqual(
      connectionAgeOptions({
        GRPC_MAX_CONNECTION_AGE_MS: '60000',
        GRPC_MAX_CONNECTION_AGE_GRACE_MS: '1000',
      }),
      {
        'grpc.max_connection_age_ms': 60000,
        'grpc.max_connection_age_grace_ms': 1000,
      },
    );
  });

  it('raises an age below the 10s minimum and warns', () => {
    const warnings: string[] = [];
    assert.deepEqual(
      connectionAgeOptions({ GRPC_MAX_CONNECTION_AGE_MS: '500' }, m => warnings.push(m)),
      {
        'grpc.max_connection_age_ms': 10000,
        'grpc.max_connection_age_grace_ms': 90000,
      },
    );
    assert.equal(warnings.length, 1);
    // the minimum itself and larger values pass untouched, silently
    assert.equal(
      connectionAgeOptions({ GRPC_MAX_CONNECTION_AGE_MS: '10000' }, m =>
        warnings.push(m),
      )['grpc.max_connection_age_ms'],
      10000,
    );
    assert.equal(warnings.length, 1);
  });

  it('a grace of 0 is passed through (streams are cut at max age)', () => {
    assert.equal(
      connectionAgeOptions({ GRPC_MAX_CONNECTION_AGE_GRACE_MS: '0' })[
        'grpc.max_connection_age_grace_ms'
      ],
      0,
    );
  });

  it('0 disables the limit', () => {
    assert.deepEqual(connectionAgeOptions({ GRPC_MAX_CONNECTION_AGE_MS: '0' }), {});
  });

  it('non-numeric values use the defaults', () => {
    assert.deepEqual(
      connectionAgeOptions({
        GRPC_MAX_CONNECTION_AGE_MS: 'soon',
        GRPC_MAX_CONNECTION_AGE_GRACE_MS: '-5',
      }),
      {
        'grpc.max_connection_age_ms': 300000,
        'grpc.max_connection_age_grace_ms': 90000,
      },
    );
  });

  it('a default age of 0 disables the limit unless the env sets one', () => {
    assert.deepEqual(connectionAgeOptions({}, undefined, 0), {});
    assert.deepEqual(
      connectionAgeOptions({ GRPC_MAX_CONNECTION_AGE_MS: 'x' }, undefined, 0),
      {},
    );
    assert.deepEqual(
      connectionAgeOptions({ GRPC_MAX_CONNECTION_AGE_MS: '60000' }, undefined, 0),
      {
        'grpc.max_connection_age_ms': 60000,
        'grpc.max_connection_age_grace_ms': 90000,
      },
    );
    assert.equal(
      connectionAgeOptions({ GRPC_MAX_CONNECTION_AGE_MS: '500' }, undefined, 0)[
        'grpc.max_connection_age_ms'
      ],
      10000,
    );
    assert.deepEqual(
      connectionAgeOptions({ GRPC_MAX_CONNECTION_AGE_MS: '0' }, undefined, 300000),
      {},
    );
  });
});

import { afterEach, describe, expect, it } from '@jest/globals';
import { ConfigController } from '@conduitplatform/module-tools';
import { clampClientPage } from '../pagination.js';

const originalConfig = ConfigController.getInstance().config;

function setMaxPageSize(maxPageSize: number) {
  ConfigController.getInstance().config = { cms: { maxPageSize } };
}

afterEach(() => {
  ConfigController.getInstance().config = originalConfig;
});

describe('clampClientPage', () => {
  it('uses defaults when values are missing', () => {
    setMaxPageSize(100);
    expect(clampClientPage(undefined, undefined)).toEqual({ skip: 0, limit: 25 });
  });

  it('falls back to the default for non-positive or non-numeric limits', () => {
    setMaxPageSize(100);
    expect(clampClientPage(0, 0).limit).toBe(25);
    expect(clampClientPage(0, -5).limit).toBe(25);
    expect(clampClientPage(0, 'abc').limit).toBe(25);
    expect(clampClientPage(0, NaN).limit).toBe(25);
  });

  it('resets negative or non-numeric skip to 0', () => {
    setMaxPageSize(100);
    expect(clampClientPage(-10, 5).skip).toBe(0);
    expect(clampClientPage('x', 5).skip).toBe(0);
    expect(clampClientPage('40', 5).skip).toBe(40);
  });

  it('caps the limit at the configured maximum', () => {
    setMaxPageSize(100);
    expect(clampClientPage(0, 10_000).limit).toBe(100);
    setMaxPageSize(50);
    expect(clampClientPage(0, '500').limit).toBe(50);
    expect(clampClientPage(0, 30).limit).toBe(30);
  });

  it('never defaults above the maximum', () => {
    setMaxPageSize(10);
    expect(clampClientPage(0, 0).limit).toBe(10);
  });

  it('falls back to 100 for a non-positive maximum', () => {
    setMaxPageSize(0);
    expect(clampClientPage(0, 10_000).limit).toBe(100);
  });

  it('falls back to 100 when the config has no cms section', () => {
    ConfigController.getInstance().config = {};
    expect(clampClientPage(0, 10_000).limit).toBe(100);
    expect(clampClientPage(0, undefined).limit).toBe(25);
  });
});

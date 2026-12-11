import { generateSecret, generateToken, verifyToken } from './index';

const NOW = Date.UTC(2030, 0, 1, 0, 0, 30);

describe('generateSecret', () => {
  it('returns a local SVG data URL for qr', async () => {
    const result = await generateSecret({ name: 'Conduit', account: 'user@example.com' });
    expect(result.qr.startsWith('data:image/svg+xml')).toBe(true);
    expect(result.uri.startsWith('otpauth://totp/')).toBe(true);
    expect(result.secret.length).toBeGreaterThan(0);
  });
});

describe('verifyToken', () => {
  const secret = 'JBSWY3DPEHPK3PXP';

  afterEach(() => {
    jest.useRealTimers();
  });

  function tokenAt(time: number) {
    jest.useFakeTimers({ now: time });
    return generateToken(secret)!.token;
  }

  it('accepts the current token with the default window', () => {
    const token = tokenAt(NOW);
    expect(verifyToken(secret, token)).not.toBeNull();
  });

  it('rejects a token two time steps old with the default window', () => {
    const token = tokenAt(NOW - 60_000);
    jest.setSystemTime(NOW);
    expect(verifyToken(secret, token)).toBeNull();
  });

  it('accepts a token two time steps old when an explicit window is passed', () => {
    const token = tokenAt(NOW - 60_000);
    jest.setSystemTime(NOW);
    expect(verifyToken(secret, token, 2)).not.toBeNull();
  });
});

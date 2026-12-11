import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { extractClientIp } from './extractClientIp.js';

const ENV_KEYS = [
  'TRUSTED_IP_HEADER',
  'TRUSTED_PROXY_HOPS',
  'TRUSTED_PROXY_CIDRS',
  'TRUSTED_PROXY_DEFAULTS',
  'TRUSTED_PROXY_CLOUDFLARE',
];

describe('extractClientIp', () => {
  afterEach(() => {
    for (const k of ENV_KEYS) delete process.env[k];
  });

  describe('automatic proxy detection', () => {
    it('returns an untrusted peer and ignores forwarded headers', () => {
      const headers = { 'x-forwarded-for': '6.6.6.6', 'cf-connecting-ip': '7.7.7.7' };
      assert.equal(extractClientIp(headers, '203.0.113.7'), '203.0.113.7');
    });

    it('warns once when an untrusted peer sends a forwarded header', async () => {
      const specifier = './extractClientIp.js?fresh';
      const { extractClientIp: fresh } = await import(specifier);
      const warn = console.warn;
      const messages: string[] = [];
      console.warn = (m: string) => {
        messages.push(String(m));
      };
      try {
        for (let i = 0; i < 3; i++) {
          fresh({ 'x-forwarded-for': '6.6.6.6' }, '203.0.113.7');
        }
      } finally {
        console.warn = warn;
      }
      assert.equal(messages.filter(m => m.includes('TRUSTED_PROXY_CIDRS')).length, 1);
    });

    it('returns unknown when the peer is not given', () => {
      assert.equal(extractClientIp({ 'x-forwarded-for': '1.2.3.4' }), 'unknown');
      assert.equal(extractClientIp({}), 'unknown');
    });

    it('uses the forwarded client behind a private-network proxy', () => {
      const headers = { 'x-forwarded-for': '1.2.3.4' };
      assert.equal(extractClientIp(headers, '10.0.0.5'), '1.2.3.4');
      assert.equal(extractClientIp(headers, '127.0.0.1'), '1.2.3.4');
      assert.equal(extractClientIp(headers, '192.168.1.2'), '1.2.3.4');
      assert.equal(extractClientIp(headers, '172.20.0.3'), '1.2.3.4');
      assert.equal(extractClientIp(headers, '100.64.1.1'), '1.2.3.4');
    });

    it('returns the peer when no forwarded header is present', () => {
      assert.equal(extractClientIp({}, '10.0.0.5'), '10.0.0.5');
    });

    it('ignores untrusted left-most entries', () => {
      const headers = { 'x-forwarded-for': '6.6.6.6, 1.2.3.4, 10.9.9.9' };
      assert.equal(extractClientIp(headers, '10.0.0.5'), '1.2.3.4');
    });

    it('joins repeated forwarded header values', () => {
      const headers = { 'x-forwarded-for': ['6.6.6.6, 1.2.3.4', '10.0.0.9'] };
      assert.equal(extractClientIp(headers, '10.0.0.5'), '1.2.3.4');
    });

    it('returns the left-most entry when every hop is trusted', () => {
      const headers = { 'x-forwarded-for': '10.1.1.1, 10.2.2.2' };
      assert.equal(extractClientIp(headers, '10.0.0.5'), '10.1.1.1');
    });

    it('stops at an invalid entry and returns the last trusted hop', () => {
      const headers = { 'x-forwarded-for': '1.2.3.4, garbage, 10.9.9.9' };
      assert.equal(extractClientIp(headers, '10.0.0.5'), '10.9.9.9');
      assert.equal(
        extractClientIp({ 'x-forwarded-for': '1.2.3.4, garbage' }, '10.0.0.5'),
        '10.0.0.5',
      );
    });

    it('strips ports and brackets from entries', () => {
      assert.equal(
        extractClientIp({ 'x-forwarded-for': '1.2.3.4:5678' }, '10.0.0.5'),
        '1.2.3.4',
      );
      assert.equal(
        extractClientIp({ 'x-forwarded-for': '[2001:db8::1]:123' }, '10.0.0.5'),
        '2001:db8::1',
      );
      assert.equal(
        extractClientIp({ 'x-forwarded-for': '[2001:db8::1]' }, '10.0.0.5'),
        '2001:db8::1',
      );
    });

    it('handles IPv6 peers and entries', () => {
      assert.equal(
        extractClientIp({ 'x-forwarded-for': '2001:db8::1' }, '::1'),
        '2001:db8::1',
      );
      assert.equal(
        extractClientIp({ 'x-forwarded-for': '2001:db8::1' }, 'fd00::5'),
        '2001:db8::1',
      );
      assert.equal(
        extractClientIp({ 'x-forwarded-for': '6.6.6.6' }, '2001:db8::99'),
        '2001:db8::99',
      );
      assert.equal(
        extractClientIp(
          {
            'x-forwarded-for': '2001:db8::1, 2606:4700::1',
            'cf-connecting-ip': '2001:db8::1',
          },
          'fe80::1',
        ),
        '2001:db8::1',
      );
    });

    it('normalises IPv4-mapped IPv6 addresses', () => {
      assert.equal(
        extractClientIp({ 'x-forwarded-for': '1.2.3.4' }, '::ffff:10.0.0.1'),
        '1.2.3.4',
      );
      assert.equal(
        extractClientIp(
          { 'x-forwarded-for': '::ffff:1.2.3.4, ::ffff:a00:2' },
          '10.0.0.1',
        ),
        '1.2.3.4',
      );
      assert.equal(
        extractClientIp({ 'x-forwarded-for': '6.6.6.6' }, '::ffff:203.0.113.7'),
        '203.0.113.7',
      );
    });
  });

  describe('cf-connecting-ip', () => {
    it('is honoured when the chain passed through Cloudflare', () => {
      const headers = {
        'x-forwarded-for': '1.2.3.4, 172.70.1.1',
        'cf-connecting-ip': '1.2.3.4',
      };
      assert.equal(extractClientIp(headers, '10.0.0.5'), '1.2.3.4');
      assert.equal(
        extractClientIp({ 'cf-connecting-ip': '1.2.3.4' }, '172.70.1.1'),
        '1.2.3.4',
      );
      assert.equal(
        extractClientIp(
          { 'x-forwarded-for': '172.70.1.1', 'cf-connecting-ip': '2001:db8::7' },
          '10.0.0.5',
        ),
        '2001:db8::7',
      );
    });

    it('is ignored without a Cloudflare hop', () => {
      const headers = { 'x-forwarded-for': '1.2.3.4', 'cf-connecting-ip': '8.8.8.8' };
      assert.equal(extractClientIp(headers, '10.0.0.5'), '1.2.3.4');
    });

    it('is ignored when the Cloudflare entry is behind an untrusted hop', () => {
      const headers = {
        'x-forwarded-for': '172.70.1.1, 1.2.3.4',
        'cf-connecting-ip': '8.8.8.8',
      };
      assert.equal(extractClientIp(headers, '10.0.0.5'), '1.2.3.4');
    });

    it('is ignored when the peer is untrusted', () => {
      const headers = { 'cf-connecting-ip': '8.8.8.8' };
      assert.equal(extractClientIp(headers, '203.0.113.7'), '203.0.113.7');
    });

    it('falls back to the Cloudflare address when invalid', () => {
      const headers = {
        'x-forwarded-for': '1.2.3.4, 172.70.1.1',
        'cf-connecting-ip': 'nope',
      };
      assert.equal(extractClientIp(headers, '10.0.0.5'), '172.70.1.1');
    });

    it('does not honour a forwarded header behind a Cloudflare peer', () => {
      const headers = { 'x-forwarded-for': '6.6.6.6', 'cf-connecting-ip': '1.2.3.4' };
      assert.equal(extractClientIp(headers, '172.70.1.1'), '1.2.3.4');
      assert.equal(
        extractClientIp({ 'x-forwarded-for': '6.6.6.6, 10.1.1.1' }, '172.70.1.1'),
        '172.70.1.1',
      );
      assert.equal(
        extractClientIp({ 'x-forwarded-for': '6.6.6.6' }, '172.70.1.1'),
        '172.70.1.1',
      );
    });

    it('stops walking at a Cloudflare entry in the forwarded chain', () => {
      const headers = { 'x-forwarded-for': '6.6.6.6, 172.70.1.1' };
      assert.equal(extractClientIp(headers, '10.0.0.5'), '172.70.1.1');
    });

    it('is not trusted when TRUSTED_PROXY_CLOUDFLARE is false', () => {
      process.env.TRUSTED_PROXY_CLOUDFLARE = 'false';
      const headers = { 'x-forwarded-for': '6.6.6.6', 'cf-connecting-ip': '1.2.3.4' };
      assert.equal(extractClientIp(headers, '172.70.1.1'), '172.70.1.1');
      assert.equal(
        extractClientIp({ 'x-forwarded-for': '1.2.3.4, 172.70.1.1' }, '10.0.0.5'),
        '172.70.1.1',
      );
    });
  });

  describe('configuration', () => {
    it('trusts additional ranges from TRUSTED_PROXY_CIDRS', () => {
      const headers = { 'x-forwarded-for': '1.2.3.4' };
      assert.equal(extractClientIp(headers, '34.120.5.6'), '34.120.5.6');
      process.env.TRUSTED_PROXY_CIDRS = '34.120.0.0/16, 35.1.1.1, 2001:db8:aa::/48';
      assert.equal(extractClientIp(headers, '34.120.5.6'), '1.2.3.4');
      assert.equal(extractClientIp(headers, '35.1.1.1'), '1.2.3.4');
      assert.equal(extractClientIp(headers, '2001:db8:aa::9'), '1.2.3.4');
      assert.equal(extractClientIp(headers, '35.1.1.2'), '35.1.1.2');
    });

    it('skips invalid TRUSTED_PROXY_CIDRS entries with a single warning', () => {
      const warn = console.warn;
      const messages: string[] = [];
      console.warn = (m: string) => {
        messages.push(m);
      };
      try {
        process.env.TRUSTED_PROXY_CIDRS = 'bogus, 1.2.3.4/99, 10.0.0.0/x, 34.120.0.0/16';
        const headers = { 'x-forwarded-for': '1.2.3.4' };
        for (let i = 0; i < 3; i++) {
          assert.equal(extractClientIp(headers, '34.120.5.6'), '1.2.3.4');
        }
      } finally {
        console.warn = warn;
      }
      assert.equal(messages.length, 1);
      assert.match(messages[0], /ignoring 3 entries/);
      assert.doesNotMatch(messages[0], /bogus/);
    });

    it('uses only explicit CIDRs when TRUSTED_PROXY_DEFAULTS is false', () => {
      const headers = { 'x-forwarded-for': '1.2.3.4' };
      process.env.TRUSTED_PROXY_DEFAULTS = 'false';
      assert.equal(extractClientIp(headers, '10.0.0.5'), '10.0.0.5');
      process.env.TRUSTED_PROXY_CIDRS = '10.0.0.0/24';
      assert.equal(extractClientIp(headers, '10.0.0.5'), '1.2.3.4');
      assert.equal(extractClientIp(headers, '10.0.1.5'), '10.0.1.5');
      assert.equal(
        extractClientIp({ 'x-forwarded-for': '1.2.3.4, 10.0.1.5' }, '10.0.0.5'),
        '10.0.1.5',
      );
    });

    it('honours TRUSTED_IP_HEADER only for a trusted peer', () => {
      const headers = { 'x-real-ip': '198.51.100.9', 'x-forwarded-for': '1.2.3.4' };
      assert.equal(extractClientIp(headers, '10.0.0.5'), '1.2.3.4');
      process.env.TRUSTED_IP_HEADER = 'x-real-ip';
      assert.equal(extractClientIp(headers, '10.0.0.5'), '198.51.100.9');
      assert.equal(extractClientIp(headers, '203.0.113.7'), '203.0.113.7');
    });
  });

  describe('fixed-hop mode', () => {
    it('selects the n-th entry from the right', () => {
      const headers = { 'x-forwarded-for': '9.9.9.9, 198.51.100.2, 203.0.113.7' };
      process.env.TRUSTED_PROXY_HOPS = '2';
      assert.equal(extractClientIp(headers, '127.0.0.1'), '198.51.100.2');
      process.env.TRUSTED_PROXY_HOPS = '1';
      assert.equal(extractClientIp(headers, '127.0.0.1'), '203.0.113.7');
      assert.equal(extractClientIp(headers, '203.0.113.50'), '203.0.113.7');
    });

    it('ignores forwarded headers when hops is 0', () => {
      process.env.TRUSTED_PROXY_HOPS = '0';
      assert.equal(
        extractClientIp({ 'x-forwarded-for': '203.0.113.7' }, '10.0.0.5'),
        '10.0.0.5',
      );
    });

    it('falls back when the value is not an IP address', () => {
      process.env.TRUSTED_PROXY_HOPS = '1';
      assert.equal(
        extractClientIp({ 'x-forwarded-for': 'not-an-ip' }, '127.0.0.1'),
        '127.0.0.1',
      );
      assert.equal(extractClientIp({ 'x-forwarded-for': 'not-an-ip' }), 'unknown');
    });
  });
});

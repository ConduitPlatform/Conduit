import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  expandIPv6,
  isBlockedAddress,
  pickAllowedAddress,
  privateHostsAllowed,
  validateOutboundUrl,
} from './ssrf.logic.js';

describe('isBlockedAddress', () => {
  it('blocks private, loopback, link-local, CGNAT, multicast and reserved IPv4', () => {
    for (const ip of [
      '0.0.0.0',
      '10.1.2.3',
      '100.64.0.1',
      '100.127.255.255',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '198.18.0.1',
      '224.0.0.1',
      '239.255.255.255',
      '255.255.255.255',
    ]) {
      assert.equal(isBlockedAddress(ip), true, ip);
    }
  });

  it('allows public IPv4', () => {
    for (const ip of [
      '8.8.8.8',
      '93.184.216.34',
      '100.63.255.255',
      '172.15.0.1',
      '172.32.0.1',
    ]) {
      assert.equal(isBlockedAddress(ip), false, ip);
    }
  });

  it('blocks private, loopback, link-local, unique-local and multicast IPv6', () => {
    for (const ip of [
      '::',
      '::1',
      'fe80::1',
      'fc00::1',
      'fd12:3456::1',
      'ff02::1',
      'fec0::1',
      '2001:db8::1',
    ]) {
      assert.equal(isBlockedAddress(ip), true, ip);
    }
  });

  it('judges IPv4 embedded in IPv6 by the IPv4 rules', () => {
    assert.equal(isBlockedAddress('::ffff:127.0.0.1'), true);
    assert.equal(isBlockedAddress('::ffff:7f00:1'), true);
    assert.equal(isBlockedAddress('::ffff:10.0.0.1'), true);
    assert.equal(isBlockedAddress('::ffff:8.8.8.8'), false);
    assert.equal(isBlockedAddress('64:ff9b::a00:1'), true);
    assert.equal(isBlockedAddress('64:ff9b::808:808'), false);
    assert.equal(isBlockedAddress('2002:7f00:1::'), true);
  });

  it('blocks transition and special-purpose IPv6 ranges', () => {
    for (const ip of [
      '64:ff9b:1::1',
      '64:ff9b:1:ffff::1',
      '2001::1',
      '2001:0:4136:e378:8000:63bf:3fff:fdd2',
      '2001:2::1',
      '2001:10::1',
      '2001:db8::1',
      '3fff::1',
      '100::1',
      '::ffff:0:7f00:1',
      '::ffff:0:a00:1',
      '5f00::1',
      '4000::1',
      'e000::1',
    ]) {
      assert.equal(isBlockedAddress(ip), true, ip);
    }
    assert.equal(isBlockedAddress('::ffff:0:808:808'), false);
  });

  it('allows public IPv6', () => {
    assert.equal(isBlockedAddress('2606:4700:4700::1111'), false);
    assert.equal(isBlockedAddress('2001:4860:4860::8888'), false);
    assert.equal(isBlockedAddress('2a00:1450:4001::1'), false);
  });

  it('blocks anything that is not an address', () => {
    assert.equal(isBlockedAddress('example.com'), true);
    assert.equal(isBlockedAddress(''), true);
  });
});

describe('expandIPv6', () => {
  it('expands compressed and dotted forms', () => {
    assert.deepEqual(expandIPv6('::1'), [0, 0, 0, 0, 0, 0, 0, 1]);
    assert.deepEqual(expandIPv6('1::'), [1, 0, 0, 0, 0, 0, 0, 0]);
    assert.deepEqual(expandIPv6('::ffff:1.2.3.4'), [0, 0, 0, 0, 0, 0xffff, 0x102, 0x304]);
    assert.equal(expandIPv6('1::2::3'), null);
    assert.equal(expandIPv6('1:2:3'), null);
  });
});

describe('validateOutboundUrl', () => {
  const strict = { allowPrivateHosts: false };

  it('accepts https URLs', () => {
    assert.equal(
      validateOutboundUrl('https://idp.example/a', strict).hostname,
      'idp.example',
    );
  });

  it('rejects http, other schemes, credentials, fragments and garbage', () => {
    for (const url of [
      'http://idp.example/',
      'ftp://idp.example/',
      'file:///etc/passwd',
      'https://user:pw@idp.example/',
      'https://idp.example/#x',
      'not a url',
    ]) {
      assert.throws(() => validateOutboundUrl(url, strict), url);
    }
  });

  it('allows http with the development override', () => {
    assert.equal(
      validateOutboundUrl('http://localhost:3000/', { allowPrivateHosts: true }).protocol,
      'http:',
    );
  });
});

describe('pickAllowedAddress', () => {
  const strict = { allowPrivateHosts: false };

  it('uses the first address when all are public', () => {
    assert.deepEqual(
      pickAllowedAddress(
        [
          { address: '93.184.216.34', family: 4 },
          { address: '2606:4700::1', family: 6 },
        ],
        strict,
      ),
      { address: '93.184.216.34', family: 4 },
    );
  });

  it('rejects the host when any answer is blocked (rebinding by mixed answers)', () => {
    assert.throws(() =>
      pickAllowedAddress(
        [
          { address: '93.184.216.34', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ],
        strict,
      ),
    );
  });

  it('rejects an empty answer and accepts private ones under the override', () => {
    assert.throws(() => pickAllowedAddress([], strict));
    assert.equal(
      pickAllowedAddress([{ address: '10.0.0.1', family: 4 }], {
        allowPrivateHosts: true,
      }).address,
      '10.0.0.1',
    );
  });
});

describe('privateHostsAllowed', () => {
  it('is an explicit opt-in', () => {
    assert.equal(privateHostsAllowed({}), false);
    assert.equal(privateHostsAllowed({ NODE_ENV: 'development' }), false);
    assert.equal(
      privateHostsAllowed({ CONDUIT_OAUTH_ALLOW_PRIVATE_HOSTS: 'true' }),
      true,
    );
    assert.equal(privateHostsAllowed({ CONDUIT_OAUTH_ALLOW_PRIVATE_HOSTS: '1' }), false);
  });
});

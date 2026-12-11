import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  clientCacheKey,
  domainMatches,
  normalizeClientId,
  secretMatchesDigest,
  sha256Hex,
} from './clientValidation.logic.js';

describe('domainMatches', () => {
  it('rejects a host that only shares a suffix with the wildcard base', () => {
    assert.equal(domainMatches('*.example.com', 'https://notexample.com'), false);
    assert.equal(domainMatches('*.example.com', 'notexample.com'), false);
    assert.equal(
      domainMatches('*.example.com', 'https://example.com.other.net:443'),
      false,
    );
  });
  it('accepts subdomains and the base domain regardless of scheme, port and case', () => {
    assert.equal(domainMatches('*.example.com', 'https://a.example.com'), true);
    assert.equal(domainMatches('*.example.com', 'https://example.com'), true);
    assert.equal(domainMatches('*.example.com', 'https://a.b.example.com'), true);
    assert.equal(domainMatches('*.example.com', 'https://A.Example.com:8443'), true);
  });
  it('compares exact domains on the hostname', () => {
    assert.equal(domainMatches('app.example.com', 'https://app.example.com:3000'), true);
    assert.equal(domainMatches('app.example.com', 'https://xapp.example.com'), false);
    assert.equal(domainMatches('app.example.com', 'app.example.com'), true);
  });
  it('accepts the catch-all domain and rejects malformed origins', () => {
    assert.equal(domainMatches('*', 'https://anything.test'), true);
    assert.equal(domainMatches('*.example.com', ''), false);
    assert.equal(domainMatches('*.example.com', 'http://'), false);
  });
});

describe('client cache key', () => {
  it('is derived from the sha256 of the client id', () => {
    assert.equal(clientCacheKey('abc'), `router:client:${sha256Hex('abc')}`);
    assert.notEqual(clientCacheKey('a'), clientCacheKey('b'));
  });
});

describe('normalizeClientId', () => {
  it('accepts strings up to 128 chars only', () => {
    assert.equal(normalizeClientId('abc'), 'abc');
    assert.equal(normalizeClientId('a'.repeat(128)), 'a'.repeat(128));
    assert.equal(normalizeClientId('a'.repeat(129)), undefined);
    assert.equal(normalizeClientId(''), undefined);
    assert.equal(normalizeClientId(['a', 'b']), undefined);
    assert.equal(normalizeClientId(undefined), undefined);
  });
});

describe('secretMatchesDigest', () => {
  it('matches the same secret and rejects others', () => {
    const digest = sha256Hex('s3cret');
    assert.equal(secretMatchesDigest('s3cret', digest), true);
    assert.equal(secretMatchesDigest('other', digest), false);
    assert.equal(secretMatchesDigest(undefined, digest), false);
    assert.equal(secretMatchesDigest(['s3cret'], digest), false);
    assert.equal(secretMatchesDigest('s3cret', 'not-hex'), false);
  });
});

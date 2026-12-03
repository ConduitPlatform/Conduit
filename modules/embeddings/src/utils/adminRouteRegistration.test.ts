import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { moduleServiceUrl, registerRoutesWithBackoff } from './adminRouteRegistration.js';

describe('moduleServiceUrl', () => {
  it('prefers SERVICE_URL, then SERVICE_IP, then the registered address', () => {
    assert.equal(
      moduleServiceUrl(
        { SERVICE_URL: 'embeddings:55165', SERVICE_IP: '10.0.0.4:55165' },
        '0.0.0.0:55165',
      ),
      'embeddings:55165',
    );
    assert.equal(
      moduleServiceUrl({ SERVICE_IP: '10.0.0.4:55165' }, '0.0.0.0:55165'),
      '10.0.0.4:55165',
    );
    assert.equal(moduleServiceUrl({}, '0.0.0.0:55165'), '0.0.0.0:55165');
  });
});

describe('registerRoutesWithBackoff', () => {
  it('passes the service url through and does not retry after success', async () => {
    const urls: string[] = [];
    await registerRoutesWithBackoff({
      serviceUrl: 'embeddings:55165',
      register: async url => {
        urls.push(url);
      },
      logError: () => {
        throw new Error('should not log');
      },
    });
    assert.deepEqual(urls, ['embeddings:55165']);
  });

  it('retries with backoff and resolves after the attempts are exhausted', async () => {
    const delays: number[] = [];
    const messages: string[] = [];
    let calls = 0;
    await registerRoutesWithBackoff({
      serviceUrl: 'embeddings:55165',
      maxAttempts: 3,
      initialDelayMs: 10,
      sleep: async ms => {
        delays.push(ms);
      },
      register: async url => {
        assert.equal(url, 'embeddings:55165');
        calls += 1;
        throw new Error('Error when registering routes');
      },
      logError: message => {
        messages.push(message);
      },
    });
    assert.equal(calls, 3);
    assert.deepEqual(delays, [10, 20]);
    assert.equal(messages.length, 3);
    assert.match(messages[0], /attempt 1 of 3/);
    assert.match(messages[2], /after 3 attempts/);
  });

  it('stops retrying once registration succeeds', async () => {
    let calls = 0;
    const delays: number[] = [];
    await registerRoutesWithBackoff({
      serviceUrl: 'embeddings:55165',
      maxAttempts: 4,
      initialDelayMs: 5,
      sleep: async ms => {
        delays.push(ms);
      },
      register: async () => {
        calls += 1;
        if (calls < 2) throw new Error('unavailable');
      },
      logError: () => undefined,
    });
    assert.equal(calls, 2);
    assert.deepEqual(delays, [5]);
  });
});

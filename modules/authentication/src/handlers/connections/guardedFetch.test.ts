import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import { AddressInfo } from 'net';
import { guardedRequest } from './guardedFetch.js';

let server: http.Server;
let base: string;

before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: 'http://127.0.0.1:1/' }).end();
    } else if (req.url === '/big') {
      res.end('x'.repeat(2000));
    } else if (req.url === '/drip') {
      res.write('x');
      const timer = setInterval(() => res.write('x'), 50);
      res.on('close', () => clearInterval(timer));
    } else if (req.url === '/slow') {
      setTimeout(() => res.end('late'), 500);
    } else if (req.url === '/echo') {
      let body = '';
      req.on('data', chunk => (body += chunk));
      req.on('end', () => res.end(`${req.method}:${req.headers['x-test']}:${body}`));
    } else {
      res.end('{"ok":true}');
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
});

describe('guardedRequest', () => {
  it('refuses private hosts and plain http by default', async () => {
    await assert.rejects(
      guardedRequest(`${base}/`, {}, { allowPrivateHosts: false }),
      /only https/,
    );
    await assert.rejects(
      guardedRequest('https://127.0.0.1/', {}, { allowPrivateHosts: false }),
      /non-public/,
    );
  });

  it('refuses a name that resolves to a private address', async () => {
    await assert.rejects(
      guardedRequest(
        'https://issuer.example/',
        {},
        {
          allowPrivateHosts: false,
          resolve: async () => [
            { address: '93.184.216.34', family: 4 },
            { address: '10.0.0.5', family: 4 },
          ],
        },
      ),
      /non-public/,
    );
  });

  it('reaches loopback with the development override', async () => {
    const res = await guardedRequest(`${base}/`, {}, { allowPrivateHosts: true });
    assert.equal(res.status, 200);
    assert.equal(res.body, '{"ok":true}');
  });

  it('pins the connection to the resolved address', async () => {
    const port = new URL(base).port;
    const res = await guardedRequest(
      `http://pinned.test:${port}/`,
      {},
      {
        allowPrivateHosts: true,
        resolve: async () => [{ address: '127.0.0.1', family: 4 }],
      },
    );
    assert.equal(res.status, 200);
  });

  it('does not follow redirects', async () => {
    const res = await guardedRequest(`${base}/redirect`, {}, { allowPrivateHosts: true });
    assert.equal(res.status, 302);
  });

  it('caps the response size', async () => {
    await assert.rejects(
      guardedRequest(`${base}/big`, {}, { allowPrivateHosts: true, maxBytes: 100 }),
    );
  });

  it('times out', async () => {
    await assert.rejects(
      guardedRequest(`${base}/slow`, {}, { allowPrivateHosts: true, timeoutMs: 50 }),
      /timed out/,
    );
  });

  it('counts the DNS lookup against the deadline', async () => {
    const started = Date.now();
    await assert.rejects(
      guardedRequest(
        'https://slow-dns.example/',
        {},
        {
          allowPrivateHosts: false,
          timeoutMs: 50,
          resolve: () => new Promise(() => undefined),
        },
      ),
      /timed out/,
    );
    assert.ok(Date.now() - started < 1000);
  });

  it('bounds the whole exchange, not only socket inactivity', async () => {
    const started = Date.now();
    await assert.rejects(
      guardedRequest(`${base}/drip`, {}, { allowPrivateHosts: true, timeoutMs: 200 }),
      /timed out/,
    );
    assert.ok(Date.now() - started < 1500);
  });

  it('sends method, headers and body', async () => {
    const res = await guardedRequest(
      `${base}/echo`,
      { method: 'POST', headers: { 'x-test': 'yes' }, body: 'a=b' },
      { allowPrivateHosts: true },
    );
    assert.equal(res.body, 'POST:yes:a=b');
  });
});

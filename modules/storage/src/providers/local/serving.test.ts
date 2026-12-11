import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { once } from 'events';
import { AddressInfo } from 'net';
import { Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { ConfigController } from '@conduitplatform/module-tools';
import { LocalStorage } from './index.js';

const originalConfig = ConfigController.getInstance().config;

describe('LocalStorage serving', () => {
  let base: string;
  let root: string;
  let storage: LocalStorage;
  let origin: string;

  before(() => {
    base = mkdtempSync(join(tmpdir(), 'conduit-local-serving-'));
  });

  after(() => {
    rmSync(base, { recursive: true, force: true });
  });

  beforeEach(async () => {
    ConfigController.getInstance().config = { maxFileSize: 8 };
    root = mkdtempSync(join(base, 'root-'));
    storage = new LocalStorage({ local: { storagePath: root, httpPort: 0 } } as never);
    const server = (storage as unknown as { _httpServer: Server })._httpServer;
    if (!server.listening) await once(server, 'listening');
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    ConfigController.getInstance().config = originalConfig;
    await storage.dispose();
  });

  const local = (url: string) => url.replace(/^http:\/\/localhost:\d+/, origin);

  it('serves with nosniff and a sandboxing policy', async () => {
    const s = storage.container('box');
    await s.store('a.txt', Buffer.from('hi'));
    const res = await fetch(local((await s.getSignedUrl('a.txt')) as string));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(
      res.headers.get('content-security-policy'),
      "default-src 'none'; sandbox",
    );
    assert.equal(await res.text(), 'hi');
  });

  it('serves active content types as attachments', async () => {
    const s = storage.container('box');
    await s.store('page.html', Buffer.from('<p>x</p>'));
    await s.store('pic.svg', Buffer.from('<svg/>'));
    for (const name of ['page.html', 'pic.svg']) {
      const res = await fetch(local((await s.getSignedUrl(name)) as string));
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-disposition') ?? '', /^attachment/);
      await res.arrayBuffer();
    }
  });

  it('binds a signed URL to its path and method', async () => {
    const s = storage.container('box');
    await s.store('a.txt', Buffer.from('a'));
    await s.store('b.txt', Buffer.from('b'));
    const signed = new URL(local((await s.getSignedUrl('a.txt')) as string));
    const other = new URL(`${origin}/box/b.txt${signed.search}`);
    assert.equal((await fetch(other)).status, 403);
    const asPut = await fetch(signed, { method: 'PUT', body: 'x' });
    assert.equal(asPut.status, 403);
  });

  it('accepts an upload URL once', async () => {
    const s = storage.container('box');
    const url = local((await s.getUploadUrl('up.txt')) as string);
    const first = await fetch(url, { method: 'PUT', body: 'abc' });
    assert.equal(first.status, 200);
    assert.equal(readFileSync(join(root, 'box', 'up.txt'), 'utf8'), 'abc');
    const second = await fetch(url, { method: 'PUT', body: 'zzz' });
    assert.equal(second.status, 403);
    assert.equal(readFileSync(join(root, 'box', 'up.txt'), 'utf8'), 'abc');
  });

  it('rejects an upload URL whose nonce was altered', async () => {
    const s = storage.container('box');
    const url = new URL(local((await s.getUploadUrl('up.txt')) as string));
    url.searchParams.set('nonce', 'f'.repeat(32));
    const res = await fetch(url, { method: 'PUT', body: 'abc' });
    assert.equal(res.status, 403);
  });

  it('rejects uploads above the size limit and keeps no partial file', async () => {
    const s = storage.container('box');
    const url = local((await s.getUploadUrl('big.txt')) as string);
    const res = await fetch(url, { method: 'PUT', body: '123456789' });
    assert.equal(res.status, 413);
    await res.arrayBuffer();
    const leftovers = readdirSync(join(root, 'box')).filter(n => n.includes('big'));
    assert.deepEqual(leftovers, []);
  });
});

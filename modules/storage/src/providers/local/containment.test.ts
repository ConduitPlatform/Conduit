import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { once } from 'events';
import { Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { LocalStorage } from './index.js';

const OUTSIDE_ERROR = /Path is outside the storage root/;
const ABSOLUTE_OUTSIDE = join(tmpdir(), 'conduit-local-storage-outside');

describe('LocalStorage path containment', () => {
  let base: string;
  let root: string;
  let outside: string;
  let storage: LocalStorage;

  before(() => {
    base = mkdtempSync(join(tmpdir(), 'conduit-local-storage-'));
  });

  after(() => {
    rmSync(base, { recursive: true, force: true });
  });

  beforeEach(async () => {
    root = mkdtempSync(join(base, 'root-'));
    outside = mkdtempSync(join(base, 'outside-'));
    storage = new LocalStorage({ local: { storagePath: root, httpPort: 0 } } as never);
    const server = (storage as unknown as { _httpServer: Server })._httpServer;
    if (!server.listening) await once(server, 'listening');
  });

  afterEach(async () => {
    await storage.dispose();
  });

  it('performs file and folder operations inside the root', async () => {
    const s = storage.container('box');
    assert.equal(await s.createFolder('box'), true);
    assert.equal(await s.createFolder('docs/'), true);
    assert.equal(await s.folderExists('docs/'), true);
    assert.equal(await s.store('docs/a.txt', Buffer.from('hello')), true);
    assert.equal(await s.exists('docs/a.txt'), true);
    assert.equal((await s.get('docs/a.txt')).toString(), 'hello');
    assert.equal(await s.delete('docs/a.txt'), true);
    assert.equal(await s.exists('docs/a.txt'), false);
    assert.equal(await s.delete('docs/a.txt'), true);
    assert.equal(await s.deleteFolder('docs/'), true);
    assert.equal(await s.deleteFolder('docs/'), true);
    assert.equal(await s.folderExists('docs/'), false);
    assert.equal(await s.folderExists('box'), true);
    assert.equal(await storage.deleteContainer('box'), true);
    assert.equal(await storage.deleteContainer('box'), true);
    assert.equal(existsSync(join(root, 'box')), false);
    assert.equal(existsSync(root), true);
  });

  it('checks and creates a container without a prior container() call', async () => {
    assert.equal(await storage.containerExists('conduit'), false);
    assert.equal(await storage.createContainer('conduit'), true);
    assert.equal(await storage.containerExists('conduit'), true);
    assert.equal(existsSync(join(root, 'conduit')), true);
  });

  it('reports paths through a regular file as missing', async () => {
    const s = storage.container('box');
    assert.equal(await s.store('a.txt', Buffer.from('x')), true);
    assert.equal(await s.exists('a.txt/b'), false);
    assert.equal(await s.folderExists('a.txt/b/'), false);
  });

  for (const key of ['../x', 'a/../../x', '../../x', '/abs/x', ABSOLUTE_OUTSIDE]) {
    it(`rejects key ${JSON.stringify(key)}`, async () => {
      const s = storage.container('box');
      await assert.rejects(s.store(key, Buffer.from('x')), OUTSIDE_ERROR);
      await assert.rejects(s.get(key), OUTSIDE_ERROR);
      await assert.rejects(s.exists(key), OUTSIDE_ERROR);
      await assert.rejects(s.delete(key), OUTSIDE_ERROR);
      await assert.rejects(s.createFolder(key), OUTSIDE_ERROR);
      await assert.rejects(s.folderExists(key), OUTSIDE_ERROR);
      await assert.rejects(s.deleteFolder(key), OUTSIDE_ERROR);
      await assert.rejects(s.getUploadUrl(key), OUTSIDE_ERROR);
      await assert.rejects(s.getPublicUrl(key), OUTSIDE_ERROR);
      await assert.rejects(s.getSignedUrl(key), OUTSIDE_ERROR);
      assert.deepEqual(readdirSync(outside), []);
      assert.equal(existsSync(join(base, 'x')), false);
      assert.equal(existsSync(ABSOLUTE_OUTSIDE), false);
    });
  }

  for (const container of ['..', '../other', '', '.', 'a/../..']) {
    it(`rejects container ${JSON.stringify(container)}`, async () => {
      const s = storage.container(container);
      await assert.rejects(s.store('f.txt', Buffer.from('x')), OUTSIDE_ERROR);
      await assert.rejects(s.get('f.txt'), OUTSIDE_ERROR);
      await assert.rejects(s.exists('f.txt'), OUTSIDE_ERROR);
      await assert.rejects(s.createFolder(container), OUTSIDE_ERROR);
      await assert.rejects(s.folderExists(container), OUTSIDE_ERROR);
      await assert.rejects(storage.deleteContainer(container), OUTSIDE_ERROR);
      await assert.rejects(s.getUploadUrl('f.txt'), OUTSIDE_ERROR);
      assert.equal(existsSync(root), true);
      assert.equal(existsSync(join(base, 'f.txt')), false);
      assert.equal(existsSync(join(base, 'other')), false);
    });
  }

  for (const key of ['..\\x', '..\\..\\x', 'a%2fb']) {
    it(`keeps literal key ${JSON.stringify(key)} inside the root`, async () => {
      const s = storage.container('box');
      assert.equal(await s.store(key, Buffer.from('ok')), true);
      assert.equal(await s.exists(key), true);
      assert.equal((await s.get(key)).toString(), 'ok');
      assert.equal(existsSync(join(root, 'box', key)), true);
      assert.deepEqual(readdirSync(outside), []);
      assert.deepEqual(
        readdirSync(base).filter(
          name => !name.startsWith('root-') && !name.startsWith('outside-'),
        ),
        [],
      );
    });
  }

  it('rejects access through a symlink that points outside the root', async () => {
    writeFileSync(join(outside, 'outside.txt'), 'x');
    mkdirSync(join(root, 'box'));
    symlinkSync(outside, join(root, 'box', 'link'));
    symlinkSync(join(outside, 'outside.txt'), join(root, 'box', 'file-link'));
    symlinkSync(join(outside, 'missing.txt'), join(root, 'box', 'dangling'));
    const s = storage.container('box');

    await assert.rejects(s.get('link/outside.txt'), OUTSIDE_ERROR);
    await assert.rejects(s.get('file-link'), OUTSIDE_ERROR);
    await assert.rejects(s.store('link/new.txt', Buffer.from('x')), OUTSIDE_ERROR);
    await assert.rejects(s.store('link/outside.txt', Buffer.from('x')), OUTSIDE_ERROR);
    await assert.rejects(s.store('file-link', Buffer.from('x')), OUTSIDE_ERROR);
    await assert.rejects(s.store('dangling', Buffer.from('x')), OUTSIDE_ERROR);
    await assert.rejects(s.store('link/sub/new.txt', Buffer.from('x')), OUTSIDE_ERROR);
    assert.deepEqual(readdirSync(outside), ['outside.txt']);
  });

  it('rejects a container that is a symlink pointing outside the root', async () => {
    symlinkSync(outside, join(root, 'linked'));
    const s = storage.container('linked');
    await assert.rejects(s.store('f.txt', Buffer.from('x')), OUTSIDE_ERROR);
    await assert.rejects(storage.deleteContainer('linked'), OUTSIDE_ERROR);
    assert.deepEqual(readdirSync(outside), []);
    assert.equal(existsSync(outside), true);
  });
});

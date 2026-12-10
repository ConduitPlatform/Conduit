import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getConduitCode } from '@conduitplatform/grpc-sdk';
import { File } from '../models/index.js';
import { assertValidFileName, normalizeFolderPath, validateName } from './index.js';

const originalFileGetInstance = File.getInstance.bind(File);

afterEach(() => {
  File.getInstance = originalFileGetInstance;
});

function hasCode(code: string) {
  return (error: unknown) => getConduitCode(error) === code;
}

describe('normalizeFolderPath', () => {
  const accepted: Array<[string | undefined, string]> = [
    [undefined, '/'],
    ['', '/'],
    ['   ', '/'],
    ['/', '/'],
    [' / ', '/'],
    ['a', 'a/'],
    ['a/b', 'a/b/'],
    ['/a/b/', 'a/b/'],
    ['a//b', 'a/b/'],
    ['./a', 'a/'],
    ['a/./b', 'a/b/'],
    ['a..b/', 'a..b/'],
    ['...', '.../'],
    ['.hidden/x', '.hidden/x/'],
  ];

  for (const [input, expected] of accepted) {
    it(`accepts ${JSON.stringify(input)} -> ${JSON.stringify(expected)}`, () => {
      assert.equal(normalizeFolderPath(input), expected);
    });
  }

  const rejected: string[] = [
    '..',
    '../',
    '../a',
    'a/../b',
    'a/..',
    '/..',
    '/../a',
    'a/b/../../..',
    'a\\b',
    '..\\a',
    'a\0b',
    '//a',
    '///a/b',
  ];

  for (const input of rejected) {
    it(`rejects ${JSON.stringify(input)} with INVALID_FOLDER_PATH`, () => {
      assert.throws(() => normalizeFolderPath(input), hasCode('INVALID_FOLDER_PATH'));
    });
  }
});

describe('assertValidFileName', () => {
  const accepted = [
    'a.txt',
    'a..b',
    '...',
    '.hidden',
    'name with spaces (1).txt',
    'archive.tar.gz',
  ];

  for (const name of accepted) {
    it(`accepts ${JSON.stringify(name)}`, () => {
      assert.doesNotThrow(() => assertValidFileName(name));
    });
  }

  const rejected = [
    '.',
    '..',
    'a/b',
    '/a',
    'a/',
    '../a',
    '../../a/b',
    'a\\b',
    '..\\a',
    'a\0b',
    '\0',
  ];

  for (const name of rejected) {
    it(`rejects ${JSON.stringify(name)} with INVALID_FILE_NAME`, () => {
      assert.throws(() => assertValidFileName(name), hasCode('INVALID_FILE_NAME'));
    });
  }
});

describe('validateName', () => {
  function stubFileModelThatMustNotBeCalled() {
    let calls = 0;
    File.getInstance = (() => {
      calls++;
      throw new Error('File model must not be accessed for an invalid name');
    }) as unknown as typeof File.getInstance;
    return () => calls;
  }

  for (const name of ['..', '../a.txt', 'a/b.txt', 'a\\b.txt', 'a\0b']) {
    it(`rejects ${JSON.stringify(name)} with INVALID_FILE_NAME before any DB access`, async () => {
      const callCount = stubFileModelThatMustNotBeCalled();
      await assert.rejects(
        validateName(name, 'folder/', 'container'),
        hasCode('INVALID_FILE_NAME'),
      );
      assert.equal(callCount(), 0);
    });
  }

  it('returns a random UUID when no name is provided without DB access', async () => {
    const callCount = stubFileModelThatMustNotBeCalled();
    const result = await validateName(undefined, 'folder/', 'container');
    assert.match(
      result,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    assert.equal(callCount(), 0);
  });
});

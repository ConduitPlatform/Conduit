import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { status } from '@grpc/grpc-js';
import { GrpcError, getConduitCode } from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import {
  actorSubject,
  canAccessUnmanagedFile,
  escapeRegex,
  folderPrefixRegex,
  isAuthzEnabled,
  isMissingRelationError,
  isDefaultContainer,
  isUsableSubject,
  parsePersonalFolderOwner,
  personalFolderName,
  resolveClientFolder,
  resolveFileId,
  resolveScope,
  resolveUserId,
  rethrowGrpcOrInternal,
} from '../authz/helpers.js';
import { SYSTEM_FILE_OWNER } from '../constants/owner.js';

const originalConfig = ConfigController.getInstance().config;

afterEach(() => {
  ConfigController.getInstance().config = originalConfig;
});

describe('personal folder resolution', () => {
  it('uses cnd_<userId>/ when the folder is omitted', () => {
    assert.equal(resolveClientFolder(undefined, 'user-1'), 'cnd_user-1/');
    assert.equal(resolveClientFolder('', 'user-1'), 'cnd_user-1/');
    assert.equal(resolveClientFolder('   ', 'user-1'), 'cnd_user-1/');
    assert.equal(personalFolderName('user-1'), 'cnd_user-1/');
  });

  it('keeps an explicit root or named folder', () => {
    assert.equal(resolveClientFolder('/', 'user-1'), '/');
    assert.equal(resolveClientFolder('docs', 'user-1'), 'docs/');
    assert.equal(resolveClientFolder('docs/nested', 'user-1'), 'docs/nested/');
  });

  it('parses the personal-folder owner from a path', () => {
    assert.equal(parsePersonalFolderOwner('cnd_other/'), 'other');
    assert.equal(parsePersonalFolderOwner('cnd_other/sub/'), 'other');
    assert.equal(parsePersonalFolderOwner('docs/'), undefined);
  });
});

describe('request field resolution', () => {
  it('reads gRPC delete ids from params and falls back to urlParams', () => {
    assert.equal(
      resolveFileId({ params: { id: 'from-params' }, urlParams: {} }),
      'from-params',
    );
    assert.equal(
      resolveFileId({ params: {}, urlParams: { id: 'from-url' } }),
      'from-url',
    );
    assert.equal(
      resolveFileId({ params: { id: 'from-params' }, urlParams: { id: 'from-url' } }),
      'from-params',
    );
    assert.equal(resolveFileId({ params: {}, urlParams: {} }), undefined);
  });

  it('resolves scope from queryParams or params', () => {
    assert.equal(
      resolveScope({ queryParams: { scope: 'Team:t1' }, params: {} }),
      'Team:t1',
    );
    assert.equal(
      resolveScope({ queryParams: {}, params: { scope: 'Team:t2' } }),
      'Team:t2',
    );
  });

  it('does not throw when user is missing', () => {
    assert.equal(resolveUserId({ context: {} }), undefined);
    assert.equal(resolveUserId({ context: { user: {} } }), undefined);
    assert.equal(resolveUserId({ context: { user: { _id: '' } } }), undefined);
    assert.equal(resolveUserId({ context: { user: { _id: 'u1' } } }), 'u1');
    assert.equal(actorSubject({ context: { user: { _id: 'u1' } } }), 'User:u1');
    assert.equal(
      actorSubject({
        context: { user: { _id: 'u1' } },
        queryParams: { scope: 'Team:t1' },
      }),
      'User:u1',
    );
    assert.equal(
      actorSubject({ context: { user: { _id: 'u1' } } }, 'Team:t1'),
      'Team:t1',
    );
  });
});

describe('authz helpers', () => {
  it('escapes regex metacharacters for folder prefix deletes', () => {
    assert.equal(escapeRegex('foo.bar/'), 'foo\\.bar/');
    assert.deepEqual(folderPrefixRegex('foo.bar/'), { $regex: '^foo\\.bar/' });
  });

  it('treats empty subjects as unusable', () => {
    assert.equal(isUsableSubject(undefined), false);
    assert.equal(isUsableSubject(''), false);
    assert.equal(isUsableSubject('User:1'), true);
  });

  it('reads authz and default container from config', () => {
    ConfigController.getInstance().config = {
      authorization: { enabled: true },
      defaultContainer: 'conduit',
    };
    assert.equal(isAuthzEnabled(), true);
    assert.equal(isDefaultContainer('conduit'), true);
    assert.equal(isDefaultContainer('other'), false);

    ConfigController.getInstance().config = {
      authorization: { enabled: false },
      defaultContainer: 'conduit',
    };
    assert.equal(isAuthzEnabled(), false);
  });

  it('rethrows GrpcError 403/404 instead of wrapping them as INTERNAL', () => {
    const denied = new GrpcError(status.PERMISSION_DENIED, 'nope');
    assert.throws(
      () => rethrowGrpcOrInternal(denied),
      (error: unknown) => {
        return error instanceof GrpcError && error.code === status.PERMISSION_DENIED;
      },
    );
    const missing = new GrpcError(status.NOT_FOUND, 'gone');
    assert.throws(
      () => rethrowGrpcOrInternal(missing),
      (error: unknown) => {
        return error instanceof GrpcError && error.code === status.NOT_FOUND;
      },
    );
    assert.throws(
      () => rethrowGrpcOrInternal(new Error('boom')),
      (error: unknown) => {
        return (
          error instanceof GrpcError &&
          error.code === status.INTERNAL &&
          getConduitCode(error) === 'STORAGE_OPERATION_FAILED' &&
          !String(error.message).includes('boom')
        );
      },
    );
  });

  it('keeps status and conduitCode of errors returned by other modules', () => {
    const upstream = Object.assign(new Error('relation gone'), {
      code: status.NOT_FOUND,
      details: JSON.stringify({
        message: 'No relations found',
        conduitCode: 'RELATION_NOT_FOUND',
      }),
    });
    assert.throws(
      () => rethrowGrpcOrInternal(upstream),
      (error: unknown) => error === upstream,
    );
  });

  it('detects missing relations by conduitCode or legacy text', () => {
    assert.equal(
      isMissingRelationError(
        Object.assign(new Error('x'), {
          code: status.NOT_FOUND,
          details: JSON.stringify({ message: 'x', conduitCode: 'RELATION_NOT_FOUND' }),
        }),
      ),
      true,
    );
    assert.equal(isMissingRelationError(new Error('No relations found')), true);
    assert.equal(isMissingRelationError(new Error('Relation does not exist')), true);
    assert.equal(isMissingRelationError(new Error('other')), false);
  });
});

describe('canAccessUnmanagedFile', () => {
  it('lets the owner do everything', () => {
    for (const action of ['read', 'edit', 'delete'] as const) {
      assert.equal(canAccessUnmanagedFile({ owner: 'u1' }, 'u1', {}, action), true);
      assert.equal(
        canAccessUnmanagedFile({ owner: { _id: 'u1' } }, 'u1', {}, action),
        true,
      );
    }
  });

  it('lets other authenticated users read an owned file by default, never write it', () => {
    assert.equal(canAccessUnmanagedFile({ owner: 'u1' }, 'u2', {}), true);
    assert.equal(
      canAccessUnmanagedFile({ owner: { _id: 'u1' } }, 'u2', {}, 'read'),
      true,
    );
    assert.equal(canAccessUnmanagedFile({ owner: 'u1' }, 'u2', {}, 'edit'), false);
    assert.equal(canAccessUnmanagedFile({ owner: 'u1' }, 'u2', {}, 'delete'), false);
  });

  it('limits reads to the owner when privateFileReadAccess is owner', () => {
    const cfg = { privateFileReadAccess: 'owner' };
    assert.equal(canAccessUnmanagedFile({ owner: 'u1' }, 'u1', cfg, 'read'), true);
    assert.equal(canAccessUnmanagedFile({ owner: 'u1' }, 'u2', cfg, 'read'), false);
  });

  it('keeps system-owned files away from clients', () => {
    for (const cfg of [{}, { privateFileReadAccess: 'authenticated' }]) {
      for (const action of ['read', 'edit', 'delete'] as const) {
        assert.equal(
          canAccessUnmanagedFile({ owner: SYSTEM_FILE_OWNER }, 'u1', cfg, action),
          false,
        );
      }
    }
  });

  it('treats an unowned file as read-only for clients', () => {
    assert.equal(canAccessUnmanagedFile({}, 'u2', {}), true);
    assert.equal(
      canAccessUnmanagedFile({}, 'u2', { legacyUnownedFileAccess: 'authenticated' }),
      true,
    );
    assert.equal(canAccessUnmanagedFile({}, 'u2', {}, 'edit'), false);
    assert.equal(canAccessUnmanagedFile({}, 'u2', {}, 'delete'), false);
  });

  it('denies an unowned file when legacy access is deny', () => {
    assert.equal(
      canAccessUnmanagedFile({}, 'u2', { legacyUnownedFileAccess: 'deny' }),
      false,
    );
    assert.equal(
      canAccessUnmanagedFile({ owner: 'u2' }, 'u2', { legacyUnownedFileAccess: 'deny' }),
      true,
    );
  });

  it('allows everything when ownership enforcement is off', () => {
    const cfg = { enforceFileOwnership: false, legacyUnownedFileAccess: 'deny' };
    assert.equal(canAccessUnmanagedFile({ owner: 'u1' }, 'u2', cfg, 'delete'), true);
    assert.equal(canAccessUnmanagedFile({}, 'u2', cfg, 'edit'), true);
  });
});

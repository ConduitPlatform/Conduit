import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { status } from '@grpc/grpc-js';
import {
  ConduitGrpcSdk,
  GrpcError,
  ParsedRouterRequest,
  getConduitCode,
} from '@conduitplatform/grpc-sdk';
import { ConfigController } from '@conduitplatform/module-tools';
import { _StorageContainer, _StorageFolder, File } from '../models/index.js';
import { FileHandlers } from '../handlers/file.js';
import { AdminFileHandlers } from '../admin/adminFile.js';
import { storeNewFile } from '../utils/index.js';

const originalConfig = ConfigController.getInstance().config;
const originalContainerGetInstance =
  _StorageContainer.getInstance.bind(_StorageContainer);
const originalFileGetInstance = File.getInstance.bind(File);
const originalFolderGetInstance = _StorageFolder.getInstance.bind(_StorageFolder);

afterEach(() => {
  ConfigController.getInstance().config = originalConfig;
  _StorageContainer.getInstance = originalContainerGetInstance;
  File.getInstance = originalFileGetInstance;
  _StorageFolder.getInstance = originalFolderGetInstance;
});

function request(
  overrides: Partial<ParsedRouterRequest['request']> = {},
): ParsedRouterRequest {
  return {
    request: {
      params: {},
      urlParams: {},
      queryParams: {},
      bodyParams: {},
      path: '',
      headers: {},
      rawHeaders: [],
      rawBody: Buffer.alloc(0),
      context: {},
      cookies: {},
      ...overrides,
    },
  } as ParsedRouterRequest;
}

function stubModels(args: {
  containers?: Array<{ _id: string; name: string }>;
  files?: Array<Record<string, unknown>>;
}) {
  _StorageContainer.getInstance = (() => ({
    findOne: async (query: { name?: string }) =>
      args.containers?.find(doc => doc.name === query.name) ?? null,
    findMany: async (query: { name?: { $in: string[] } }) => {
      const names = query.name?.$in;
      return names
        ? (args.containers ?? []).filter(doc => names.includes(doc.name))
        : (args.containers ?? []);
    },
  })) as unknown as typeof _StorageContainer.getInstance;
  File.getInstance = (() => ({
    findOne: async (query: { _id?: string }) =>
      args.files?.find(doc => doc._id === query._id) ?? null,
    findByIdAndUpdate: async (id: string, update: Record<string, unknown>) => ({
      ...args.files?.find(doc => doc._id === id),
      ...update,
    }),
    deleteOne: async () => undefined,
  })) as unknown as typeof File.getInstance;
}

function handlers(authz: {
  can?: (input: {
    subject: string;
    actions: string[];
    resource: string;
  }) => Promise<{ allow: boolean }>;
  createRelation?: (input: { subject: string; resource: string }) => Promise<void>;
  store?: () => Promise<boolean>;
  deleteAllRelations?: () => Promise<void>;
  findRelation?: (input: { resource: string }) => Promise<{
    relations: Array<{ relation: string }>;
    count: number;
  }>;
  managed?: string[];
}) {
  const managed = new Set(authz.managed ?? []);
  const grpcSdk = {
    databaseProvider: {},
    authorization: {
      can: authz.can ?? (async () => ({ allow: true })),
      deleteAllRelations: authz.deleteAllRelations ?? (async () => undefined),
      createRelation: authz.createRelation ?? (async () => undefined),
      findRelation:
        authz.findRelation ??
        (async ({ resource }: { resource: string }) => {
          const relations = managed.has(resource)
            ? [{ relation: 'owner', resource }]
            : [];
          return { relations, count: relations.length };
        }),
    },
  } as unknown as ConduitGrpcSdk;
  const storage = {
    container: () => ({
      store: authz.store ?? (async () => true),
      delete: async () => true,
      getSignedUrl: async () => 'https://signed.example/file',
      getUploadUrl: async () => 'https://upload.example/file',
    }),
  };
  return new FileHandlers(grpcSdk, storage as never);
}

describe('client container create', () => {
  it('returns 404 for a missing container even when allowContainerCreation is true', async () => {
    ConfigController.getInstance().config = {
      authorization: { enabled: true },
      defaultContainer: 'conduit',
      allowContainerCreation: true,
    };
    stubModels({ containers: [{ _id: 'c1', name: 'conduit' }] });
    const fileHandlers = handlers({});
    await assert.rejects(
      () =>
        fileHandlers.createFile(
          request({
            params: { name: 'a.txt', data: 'Zg==', container: 'missing' },
            context: { user: { _id: 'u1' } },
          }),
        ),
      (error: unknown) =>
        error instanceof GrpcError &&
        error.code === status.NOT_FOUND &&
        getConduitCode(error) === 'CONTAINER_NOT_FOUND',
    );
  });
});

describe('safe user access', () => {
  it('denies a private get without a user instead of throwing TypeError', async () => {
    ConfigController.getInstance().config = {
      authorization: { enabled: true },
      defaultContainer: 'conduit',
    };
    stubModels({
      files: [
        {
          _id: 'file-1',
          isPublic: false,
          name: 'a.txt',
          container: 'conduit',
          folder: '/',
        },
      ],
    });
    const fileHandlers = handlers({});
    await assert.rejects(
      () => fileHandlers.getFile(request({ params: { id: 'file-1' }, context: {} })),
      (error: unknown) =>
        error instanceof GrpcError && error.code === status.PERMISSION_DENIED,
    );
  });

  it('allows public file read without auth', async () => {
    ConfigController.getInstance().config = {
      authorization: { enabled: true },
      defaultContainer: 'conduit',
    };
    stubModels({
      containers: [{ _id: 'c1', name: 'public' }],
      files: [
        {
          _id: 'file-2',
          isPublic: true,
          name: 'banner.png',
          container: 'public',
          folder: '/',
          url: 'https://cdn.example/banner.png',
        },
      ],
    });
    const fileHandlers = handlers({
      can: async () => {
        throw new Error('authz should not run for public reads');
      },
    });
    const result = (await fileHandlers.getFile(
      request({ params: { id: 'file-2' }, context: {} }),
    )) as { _id: string };
    assert.equal(result._id, 'file-2');
  });
});

describe('denied delete status', () => {
  it('keeps PERMISSION_DENIED instead of wrapping it as INTERNAL 500', async () => {
    ConfigController.getInstance().config = {
      authorization: { enabled: true },
      defaultContainer: 'conduit',
    };
    stubModels({
      files: [
        {
          _id: 'file-3',
          isPublic: false,
          name: 'a.txt',
          container: 'conduit',
          folder: '/',
        },
      ],
    });
    const fileHandlers = handlers({
      can: async () => ({ allow: false }),
    });
    await assert.rejects(
      () =>
        fileHandlers.deleteFile(
          request({
            params: { id: 'file-3' },
            context: { user: { _id: 'u1' } },
          }),
        ),
      (error: unknown) =>
        error instanceof GrpcError && error.code === status.PERMISSION_DENIED,
    );
  });
});

describe('gRPC deleteFile id', () => {
  it('deletes using params.id when urlParams is empty', async () => {
    ConfigController.getInstance().config = {
      authorization: { enabled: false },
      defaultContainer: 'conduit',
    };
    let deletedId: string | undefined;
    File.getInstance = (() => ({
      findOne: async (query: { _id?: string }) =>
        query._id === 'grpc-file'
          ? {
              _id: 'grpc-file',
              container: 'conduit',
              folder: '/',
              name: 'a.txt',
              size: 1,
              owner: 'u1',
            }
          : null,
      deleteOne: async (query: { _id?: string }) => {
        deletedId = query._id;
      },
    })) as unknown as typeof File.getInstance;
    const fileHandlers = handlers({});
    const result = (await fileHandlers.deleteFile(
      request({
        params: { id: 'grpc-file' },
        urlParams: {},
        context: { user: { _id: 'u1' } },
      }),
    )) as { success: boolean };
    assert.equal(result.success, true);
    assert.equal(deletedId, 'grpc-file');
  });
});

describe('a file deletion that failed', () => {
  for (const [caller, Handlers] of [
    ['a user', FileHandlers],
    ['an admin', AdminFileHandlers],
  ] as const) {
    for (const failing of ['provider', 'relations', 'document']) {
      it(`can be repeated by ${caller} (${failing})`, async () => {
        ConfigController.getInstance().config = {
          authorization: { enabled: true },
          defaultContainer: 'conduit',
        };
        const stored = new Set(['provider', 'relations', 'document']);
        let fails = true;
        const remove = async (what: string) => {
          if (what === failing && fails) {
            fails = false;
            throw new Error(`${what} unavailable`);
          }
          stored.delete(what);
          return true;
        };
        const file = { _id: 'f1', container: 'c', folder: '/', name: 'a.txt', size: 1 };
        File.getInstance = (() => ({
          findOne: async () => (stored.has('document') ? file : null),
          deleteOne: () => remove('document'),
        })) as unknown as typeof File.getInstance;
        const grpcSdk = {
          databaseProvider: {},
          authorization: {
            can: async () => ({ allow: stored.has('relations') }),
            deleteAllRelations: () => remove('relations'),
          },
        } as unknown as ConduitGrpcSdk;
        const storage = { container: () => ({ delete: () => remove('provider') }) };
        const deletion = () =>
          new Handlers(grpcSdk, storage as never).deleteFile(
            request({ params: { id: 'f1' }, context: { user: { _id: 'u1' } } }),
          );
        await assert.rejects(deletion);
        // Without the last step nobody is related to the file, so only an admin can.
        if (failing === 'document' && Handlers === FileHandlers) {
          assert.deepEqual([...stored], ['document']);
          return;
        }
        assert.deepEqual(await deletion(), { success: true });
        assert.deepEqual([...stored], []);
      });
    }
  }
});

describe('scope and team', () => {
  it('denies create when the user cannot edit the given scope', async () => {
    ConfigController.getInstance().config = {
      authorization: { enabled: true },
      defaultContainer: 'conduit',
    };
    stubModels({ containers: [{ _id: 'c1', name: 'conduit' }] });
    const fileHandlers = handlers({
      can: async input => ({ allow: input.resource !== 'Team:t1' }),
    });
    await assert.rejects(
      () =>
        fileHandlers.createFile(
          request({
            params: { name: 'a.txt', data: 'Zg==', scope: 'Team:t1' },
            queryParams: { scope: 'Team:t1' },
            context: { user: { _id: 'u1' } },
          }),
        ),
      (error: unknown) =>
        error instanceof GrpcError &&
        error.code === status.PERMISSION_DENIED &&
        getConduitCode(error) === 'SCOPE_CREATE_FILE_DENIED',
    );
  });
});

describe('scope on update', () => {
  const ownedFile = {
    _id: 'f1',
    isPublic: false,
    name: 'a.txt',
    container: 'conduit',
    folder: '/',
    size: 1,
  };

  function enableAuthz() {
    ConfigController.getInstance().config = {
      authorization: { enabled: true },
      defaultContainer: 'conduit',
    };
    stubModels({ containers: [{ _id: 'c1', name: 'conduit' }], files: [ownedFile] });
  }

  it('denies a PATCH with a scope the caller cannot edit before touching storage', async () => {
    enableAuthz();
    let stores = 0;
    const relations: string[] = [];
    const fileHandlers = handlers({
      can: async input => ({ allow: input.resource !== 'Team:t1' }),
      createRelation: async input => {
        relations.push(input.subject);
      },
      store: async () => {
        stores += 1;
        return true;
      },
    });
    for (const call of [
      () =>
        fileHandlers.updateFile(
          request({
            params: { id: 'f1', data: 'Zg==' },
            queryParams: { scope: 'Team:t1' },
            context: { user: { _id: 'u1' } },
          }),
        ),
      () =>
        fileHandlers.updateFileUploadUrl(
          request({
            params: { id: 'f1', folder: 'shared' },
            queryParams: { scope: 'Team:t1' },
            context: { user: { _id: 'u1' } },
          }),
        ),
    ]) {
      await assert.rejects(
        call,
        (error: unknown) =>
          error instanceof GrpcError &&
          getConduitCode(error) === 'SCOPE_CREATE_FILE_DENIED',
      );
    }
    assert.equal(stores, 0);
    assert.deepEqual(relations, []);
  });

  it('checks the scope as the caller and makes the verified scope an owner', async () => {
    enableAuthz();
    const checks: string[] = [];
    const relations: Array<{ subject: string; resource: string }> = [];
    const fileHandlers = handlers({
      can: async input => {
        checks.push(`${input.subject}->${input.resource}`);
        return { allow: true };
      },
      createRelation: async input => {
        relations.push({ subject: input.subject, resource: input.resource });
      },
    });
    await fileHandlers.updateFile(
      request({
        params: { id: 'f1', data: 'Zg==' },
        queryParams: { scope: 'Team:t1' },
        context: { user: { _id: 'u1' } },
      }),
    );
    assert.ok(checks.includes('User:u1->Team:t1'));
    assert.deepEqual(relations, [{ subject: 'Team:t1', resource: 'File:f1' }]);
  });

  it('checks the upload-url scope as the caller and makes the verified scope an owner', async () => {
    enableAuthz();
    const checks: string[] = [];
    const relations: Array<{ subject: string; resource: string }> = [];
    const fileHandlers = handlers({
      can: async input => {
        checks.push(`${input.subject}->${input.resource}`);
        return { allow: true };
      },
      createRelation: async input => {
        relations.push({ subject: input.subject, resource: input.resource });
      },
    });
    const result = (await fileHandlers.updateFileUploadUrl(
      request({
        params: { id: 'f1' },
        queryParams: { scope: 'Team:t1' },
        context: { user: { _id: 'u1' } },
      }),
    )) as { url: string };
    assert.equal(result.url, 'https://upload.example/file');
    assert.ok(checks.includes('User:u1->Team:t1'));
    assert.deepEqual(relations, [{ subject: 'Team:t1', resource: 'File:f1' }]);
  });

  it('keeps the no-scope PATCH unchanged', async () => {
    enableAuthz();
    const checks: string[] = [];
    const relations: string[] = [];
    const fileHandlers = handlers({
      can: async input => {
        checks.push(input.resource);
        return { allow: true };
      },
      createRelation: async input => {
        relations.push(input.subject);
      },
    });
    await fileHandlers.updateFile(
      request({
        params: { id: 'f1', data: 'Zg==' },
        context: { user: { _id: 'u1' } },
      }),
    );
    assert.deepEqual(checks, ['File:f1']);
    assert.deepEqual(relations, []);
  });

  it('rejects a PATCH name with a path separator', async () => {
    enableAuthz();
    const fileHandlers = handlers({});
    await assert.rejects(
      () =>
        fileHandlers.updateFile(
          request({
            params: { id: 'f1', data: 'Zg==', name: '../a.txt' },
            context: { user: { _id: 'u1' } },
          }),
        ),
      (error: unknown) =>
        error instanceof GrpcError && getConduitCode(error) === 'INVALID_FILE_NAME',
    );
  });
});

describe('container create access', () => {
  it('skips can(edit) on an unmanaged named container', async () => {
    ConfigController.getInstance().config = {
      authorization: { enabled: true },
      defaultContainer: 'conduit',
    };
    stubModels({ containers: [{ _id: 'c2', name: 'photos' }] });
    let canCalls = 0;
    const fileHandlers = handlers({
      can: async () => {
        canCalls += 1;
        return { allow: false };
      },
    });
    await fileHandlers.fileAccessCheck(
      'create',
      request({
        params: {},
        context: { user: { _id: 'u1' } },
      }).request,
      undefined,
      'photos',
    );
    assert.equal(canCalls, 0);
  });

  it('fails closed when findRelation throws for a named container', async () => {
    ConfigController.getInstance().config = {
      authorization: { enabled: true },
      defaultContainer: 'conduit',
    };
    stubModels({ containers: [{ _id: 'c2', name: 'photos' }] });
    const fileHandlers = handlers({
      findRelation: async () => {
        throw new Error('authorization down');
      },
    });
    await assert.rejects(
      () =>
        fileHandlers.fileAccessCheck(
          'create',
          request({
            params: {},
            context: { user: { _id: 'u1' } },
          }).request,
          undefined,
          'photos',
        ),
      (error: unknown) =>
        error instanceof Error && error.message === 'authorization down',
    );
  });

  it('keeps can(edit) on a managed named container', async () => {
    ConfigController.getInstance().config = {
      authorization: { enabled: true },
      defaultContainer: 'conduit',
    };
    stubModels({ containers: [{ _id: 'c2', name: 'photos' }] });
    const fileHandlers = handlers({
      managed: ['Container:c2'],
      can: async () => ({ allow: false }),
    });
    await assert.rejects(
      () =>
        fileHandlers.fileAccessCheck(
          'create',
          request({
            params: {},
            context: { user: { _id: 'u1' } },
          }).request,
          undefined,
          'photos',
        ),
      (error: unknown) =>
        error instanceof GrpcError &&
        error.code === status.PERMISSION_DENIED &&
        getConduitCode(error) === 'CONTAINER_CREATE_FILE_DENIED',
    );
  });
});

describe('old files are not backfilled', () => {
  it('denies client edit/delete of a private file with no File relations', async () => {
    ConfigController.getInstance().config = {
      authorization: { enabled: true },
      defaultContainer: 'conduit',
    };
    stubModels({
      files: [
        {
          _id: 'legacy',
          isPublic: false,
          name: 'old.txt',
          container: 'conduit',
          folder: 'docs/',
        },
      ],
    });
    const fileHandlers = handlers({
      can: async () => ({ allow: false }),
    });
    await assert.rejects(
      () =>
        fileHandlers.fileAccessCheck(
          'edit',
          request({ context: { user: { _id: 'u1' } } }).request,
          { _id: 'legacy' } as never,
        ),
      (error: unknown) =>
        error instanceof GrpcError && error.code === status.PERMISSION_DENIED,
    );
    await assert.rejects(
      () =>
        fileHandlers.fileAccessCheck(
          'delete',
          request({ context: { user: { _id: 'u1' } } }).request,
          { _id: 'legacy' } as never,
        ),
      (error: unknown) =>
        error instanceof GrpcError && error.code === status.PERMISSION_DENIED,
    );
  });

  it('allows in-place edit when the file already has a User owner', async () => {
    ConfigController.getInstance().config = {
      authorization: { enabled: true },
      defaultContainer: 'conduit',
    };
    const fileHandlers = handlers({
      can: async input => ({ allow: input.resource === 'File:owned' }),
    });
    await fileHandlers.fileAccessCheck(
      'edit',
      request({ context: { user: { _id: 'u1' } } }).request,
      { _id: 'owned' } as never,
    );
  });
});

describe('authz disabled', () => {
  it('does not call authorization.can during create access checks', async () => {
    ConfigController.getInstance().config = {
      authorization: { enabled: false },
      defaultContainer: 'conduit',
      allowContainerCreation: true,
    };
    stubModels({ containers: [{ _id: 'c1', name: 'conduit' }] });
    let canCalls = 0;
    const fileHandlers = handlers({
      can: async () => {
        canCalls += 1;
        return { allow: false };
      },
    });
    await fileHandlers.fileAccessCheck(
      'create',
      request({
        params: {},
        context: { user: { _id: 'u1' } },
      }).request,
      undefined,
      'conduit',
    );
    assert.equal(canCalls, 0);
  });
});

describe('file ownership with authorization disabled', () => {
  function disableAuthz(extra: Record<string, unknown> = {}) {
    ConfigController.getInstance().config = {
      authorization: { enabled: false },
      defaultContainer: 'conduit',
      ...extra,
    };
  }
  const file = (overrides: Record<string, unknown> = {}) => ({
    _id: 'f1',
    isPublic: false,
    name: 'a.txt',
    container: 'conduit',
    folder: '/',
    size: 1,
    ...overrides,
  });

  it('lets the owner read and, with privateFileReadAccess owner, denies other users', async () => {
    disableAuthz({ privateFileReadAccess: 'owner' });
    stubModels({ files: [file({ owner: 'u1' })] });
    const fileHandlers = handlers({});
    const owned = await fileHandlers.getFile(
      request({ params: { id: 'f1' }, context: { user: { _id: 'u1' } } }),
    );
    assert.equal((owned as { _id: string })._id, 'f1');
    await assert.rejects(
      () =>
        fileHandlers.getFile(
          request({ params: { id: 'f1' }, context: { user: { _id: 'u2' } } }),
        ),
      (error: unknown) =>
        error instanceof GrpcError && error.code === status.PERMISSION_DENIED,
    );
  });

  it('lets other authenticated users read an owned file by default', async () => {
    disableAuthz();
    stubModels({ files: [file({ owner: 'u1' })] });
    const fileHandlers = handlers({});
    const result = (await fileHandlers.getFile(
      request({ params: { id: 'f1' }, context: { user: { _id: 'u2' } } }),
    )) as Record<string, unknown>;
    assert.equal(result._id, 'f1');
  });

  it('does not expose the owner in client responses', async () => {
    disableAuthz();
    stubModels({
      files: [file({ owner: 'u1' }), file({ _id: 'f2', owner: 'u1', isPublic: true })],
    });
    const fileHandlers = handlers({});
    for (const id of ['f1', 'f2']) {
      const result = (await fileHandlers.getFile(
        request({ params: { id }, context: { user: { _id: 'u1' } } }),
      )) as Record<string, unknown>;
      assert.equal(result._id, id);
      assert.equal('owner' in result, false);
    }
  });

  it('keeps system-owned private files away from clients', async () => {
    disableAuthz();
    stubModels({ files: [file({ owner: 'system' })] });
    const fileHandlers = handlers({});
    await assert.rejects(
      () =>
        fileHandlers.getFile(
          request({ params: { id: 'f1' }, context: { user: { _id: 'u1' } } }),
        ),
      (error: unknown) =>
        error instanceof GrpcError && error.code === status.PERMISSION_DENIED,
    );
  });

  it('denies edit and delete for non-owners, including public files', async () => {
    disableAuthz();
    stubModels({ files: [file({ owner: 'u1', isPublic: true })] });
    const fileHandlers = handlers({});
    for (const call of [
      () =>
        fileHandlers.updateFile(
          request({
            params: { id: 'f1', data: 'Zg==' },
            context: { user: { _id: 'u2' } },
          }),
        ),
      () =>
        fileHandlers.deleteFile(
          request({ params: { id: 'f1' }, context: { user: { _id: 'u2' } } }),
        ),
    ]) {
      await assert.rejects(
        call,
        (error: unknown) =>
          error instanceof GrpcError && error.code === status.PERMISSION_DENIED,
      );
    }
  });

  it('reads a public file of another owner', async () => {
    disableAuthz();
    stubModels({
      containers: [{ _id: 'c1', name: 'conduit' }],
      files: [file({ owner: 'u1', isPublic: true })],
    });
    const fileHandlers = handlers({});
    const result = (await fileHandlers
      .getFileData(request({ params: { id: 'f1' }, context: { user: { _id: 'u2' } } }))
      .catch(e => e)) as unknown;
    // storage stub has no get(); the access check itself must not reject
    assert.ok(!(result instanceof GrpcError && result.code === status.PERMISSION_DENIED));
  });

  it('follows legacyUnownedFileAccess for files without an owner', async () => {
    stubModels({ files: [file()] });
    const fileHandlers = handlers({});
    const call = () =>
      fileHandlers.getFile(
        request({ params: { id: 'f1' }, context: { user: { _id: 'u2' } } }),
      );
    disableAuthz();
    assert.equal(((await call()) as { _id: string })._id, 'f1');
    // unowned files are read-only for clients
    await assert.rejects(
      () =>
        fileHandlers.deleteFile(
          request({ params: { id: 'f1' }, context: { user: { _id: 'u2' } } }),
        ),
      (error: unknown) =>
        error instanceof GrpcError && error.code === status.PERMISSION_DENIED,
    );
    disableAuthz({ legacyUnownedFileAccess: 'deny' });
    await assert.rejects(
      call,
      (error: unknown) =>
        error instanceof GrpcError && error.code === status.PERMISSION_DENIED,
    );
  });

  it('skips the ownership rule when enforceFileOwnership is false', async () => {
    disableAuthz({ enforceFileOwnership: false });
    stubModels({ files: [file({ owner: 'u1' })] });
    const fileHandlers = handlers({});
    const result = (await fileHandlers.getFile(
      request({ params: { id: 'f1' }, context: { user: { _id: 'u2' } } }),
    )) as { _id: string };
    assert.equal(result._id, 'f1');
  });

  it('stamps the creating user as owner', async () => {
    disableAuthz();
    let created: Record<string, unknown> | undefined;
    _StorageContainer.getInstance = (() => ({
      findOne: async () => ({ _id: 'c1', name: 'conduit', isPublic: false }),
      findMany: async () => [],
    })) as unknown as typeof _StorageContainer.getInstance;
    _StorageFolder.getInstance = (() => ({
      findOne: async () => null,
      create: async (doc: Record<string, unknown>) => ({ _id: 'fo1', ...doc }),
    })) as unknown as typeof _StorageFolder.getInstance;
    File.getInstance = (() => ({
      countDocuments: async () => 0,
      create: async (doc: Record<string, unknown>) => {
        created = doc;
        return { _id: 'new', ...doc };
      },
      findByIdAndUpdate: async (_id: string, update: Record<string, unknown>) => ({
        _id: 'new',
        ...created,
        ...update,
      }),
    })) as unknown as typeof File.getInstance;
    const fileHandlers = handlers({});
    await fileHandlers.createFile(
      request({
        params: { name: 'a.txt', data: 'Zg==', folder: '/' },
        context: { user: { _id: 'u1' } },
      }),
    );
    assert.equal(created?.owner, 'u1');
  });
});

describe('files created without a user', () => {
  it('are owned by the system and the owner is not returned', async () => {
    ConfigController.getInstance().config = {
      authorization: { enabled: false },
      defaultContainer: 'conduit',
    };
    let created: Record<string, unknown> | undefined;
    _StorageContainer.getInstance = (() => ({
      findOne: async () => ({ _id: 'c1', name: 'conduit', isPublic: false }),
      findMany: async () => [{ name: 'conduit', isPublic: false }],
    })) as unknown as typeof _StorageContainer.getInstance;
    File.getInstance = (() => ({
      create: async (doc: Record<string, unknown>) => {
        created = doc;
        return { _id: 'new', ...doc };
      },
    })) as unknown as typeof File.getInstance;
    const storage = { container: () => ({ store: async () => true }) };
    const stored = await storeNewFile(storage as never, {
      name: 'a.txt',
      container: 'conduit',
      folder: '/',
      data: 'Zg==',
    });
    assert.equal(created?.owner, 'system');
    assert.equal('owner' in stored, false);
  });
});

describe('file size limit', () => {
  it('rejects oversized base64 data before touching storage', async () => {
    ConfigController.getInstance().config = {
      authorization: { enabled: false },
      defaultContainer: 'conduit',
      maxFileSize: 3,
    };
    stubModels({ containers: [{ _id: 'c1', name: 'conduit' }] });
    let stores = 0;
    const fileHandlers = handlers({
      store: async () => {
        stores += 1;
        return true;
      },
    });
    await assert.rejects(
      () =>
        fileHandlers.createFile(
          request({
            params: { name: 'a.txt', data: 'AAAAAAAA' },
            context: { user: { _id: 'u1' } },
          }),
        ),
      (error: unknown) =>
        error instanceof GrpcError && getConduitCode(error) === 'FILE_TOO_LARGE',
    );
    await assert.rejects(
      () =>
        fileHandlers.createFileUploadUrl(
          request({
            params: { name: 'a.txt', size: 4 },
            context: { user: { _id: 'u1' } },
          }),
        ),
      (error: unknown) =>
        error instanceof GrpcError && getConduitCode(error) === 'FILE_TOO_LARGE',
    );
    assert.equal(stores, 0);
  });
});

describe('upload URL declared size', () => {
  const cloudConfig = {
    authorization: { enabled: false },
    defaultContainer: 'conduit',
    provider: 'aws',
    maxFileSize: 10,
  };

  function stubForUpload() {
    stubModels({ containers: [{ _id: 'c1', name: 'conduit' }] });
    _StorageFolder.getInstance = (() => ({
      findOne: async () => null,
      create: async (doc: Record<string, unknown>) => ({ _id: 'fo1', ...doc }),
    })) as unknown as typeof _StorageFolder.getInstance;
    const created: Array<Record<string, unknown>> = [];
    File.getInstance = (() => ({
      countDocuments: async () => 0,
      findOne: async () => null,
      create: async (doc: Record<string, unknown>) => {
        created.push(doc);
        return { _id: 'new', ...doc };
      },
      findByIdAndUpdate: async (_id: string, update: Record<string, unknown>) => ({
        _id: 'new',
        ...created[0],
        ...update,
      }),
    })) as unknown as typeof File.getInstance;
    return created;
  }

  it('requires a declared size for cloud providers', async () => {
    ConfigController.getInstance().config = cloudConfig;
    const created = stubForUpload();
    const fileHandlers = handlers({});
    await assert.rejects(
      () =>
        fileHandlers.createFileUploadUrl(
          request({
            params: { name: 'a.txt' },
            context: { user: { _id: 'u1' } },
          }),
        ),
      (error: unknown) =>
        error instanceof GrpcError && getConduitCode(error) === 'FILE_SIZE_REQUIRED',
    );
    await assert.rejects(
      () =>
        fileHandlers.createFileUploadUrl(
          request({
            params: { name: 'a.txt', size: 11 },
            context: { user: { _id: 'u1' } },
          }),
        ),
      (error: unknown) =>
        error instanceof GrpcError && getConduitCode(error) === 'FILE_TOO_LARGE',
    );
    assert.equal(created.length, 0);
  });

  it('passes the declared size to the provider', async () => {
    ConfigController.getInstance().config = cloudConfig;
    stubForUpload();
    let received: unknown;
    const grpcSdk = {
      databaseProvider: {},
      authorization: undefined,
    } as unknown as ConduitGrpcSdk;
    const storage = {
      container: () => ({
        store: async () => true,
        getUploadUrl: async (_name: string, size?: number) => {
          received = size;
          return 'https://upload.example/file';
        },
      }),
    };
    const fileHandlers = new FileHandlers(grpcSdk, storage as never);
    await fileHandlers.createFileUploadUrl(
      request({
        params: { name: 'a.txt', size: 7, folder: '/' },
        context: { user: { _id: 'u1' } },
      }),
    );
    assert.equal(received, 7);
  });

  it('does not require a size for the local provider', async () => {
    ConfigController.getInstance().config = { ...cloudConfig, provider: 'local' };
    stubForUpload();
    const fileHandlers = handlers({});
    const result = (await fileHandlers.createFileUploadUrl(
      request({
        params: { name: 'a.txt', folder: '/' },
        context: { user: { _id: 'u1' } },
      }),
    )) as { url: string };
    assert.equal(result.url, 'https://upload.example/file');
  });
});

describe('container move folder check', () => {
  it('prepares the destination folder when only the container changes', async () => {
    ConfigController.getInstance().config = {
      authorization: { enabled: true },
      defaultContainer: 'conduit',
    };
    stubModels({
      containers: [
        { _id: 'c1', name: 'conduit' },
        { _id: 'c2', name: 'other' },
      ],
      files: [
        {
          _id: 'f1',
          isPublic: false,
          name: 'a.txt',
          container: 'conduit',
          folder: 'docs/',
          size: 1,
        },
      ],
    });
    const folderDoc = { _id: 'dest', name: 'docs/', container: 'other' };
    _StorageFolder.getInstance = (() => ({
      findOne: async (query: { name?: string; container?: string }) =>
        query.name === folderDoc.name && query.container === folderDoc.container
          ? folderDoc
          : null,
    })) as unknown as typeof _StorageFolder.getInstance;
    const checks: string[] = [];
    const fileHandlers = handlers({
      managed: ['Folder:dest'],
      can: async input => {
        checks.push(input.resource);
        return { allow: input.resource !== 'Folder:dest' };
      },
    });
    await assert.rejects(
      () =>
        fileHandlers.updateFile(
          request({
            params: { id: 'f1', data: 'Zg==', container: 'other' },
            context: { user: { _id: 'u1' } },
          }),
        ),
      (error: unknown) =>
        error instanceof GrpcError && getConduitCode(error) === 'FOLDER_EDIT_DENIED',
    );
    assert.ok(checks.includes('Folder:dest'));
  });
});

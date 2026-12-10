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
import { _StorageContainer, File } from '../models/index.js';
import { FileHandlers } from '../handlers/file.js';

const originalConfig = ConfigController.getInstance().config;
const originalContainerGetInstance =
  _StorageContainer.getInstance.bind(_StorageContainer);
const originalFileGetInstance = File.getInstance.bind(File);

afterEach(() => {
  ConfigController.getInstance().config = originalConfig;
  _StorageContainer.getInstance = originalContainerGetInstance;
  File.getInstance = originalFileGetInstance;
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

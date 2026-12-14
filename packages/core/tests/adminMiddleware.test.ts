import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { describe, it } from 'node:test';
import jwt from 'jsonwebtoken';
import './resolveTsSources.ts';

// The model schemas import type-only names as values, which cannot be loaded without a
// compile step; the middleware only needs the model accessors, so stub them.
const modelsStub =
  'data:text/javascript,' +
  encodeURIComponent(
    'export const Admin = { getInstance() { throw new Error("not mocked"); } };' +
      'export const AdminApiToken = { getInstance() { throw new Error("not mocked"); } };' +
      'export const AdminTwoFactorSecret = { getInstance() { throw new Error("not mocked"); } };',
  );

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith('/models/index.js') && context.parentURL?.endsWith('.ts')) {
      return { url: modelsStub, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { getAdminMiddleware } =
  await import('../src/admin/middleware/Admin.middleware.ts');
const { getAuthMiddleware } = await import('../src/admin/middleware/Auth.middleware.ts');
const { Admin } = (await import(modelsStub)) as { Admin: { getInstance: () => unknown } };
const { ConfigController } = await import('@conduitplatform/module-tools');
const { markSocketHandshake } = await import('@conduitplatform/hermes');

const SECRET = 'admin-middleware-test-secret';
const MASTER_KEY = 'admin-middleware-test-master';

function configManager(env: string) {
  return { get: async () => ({ env }) };
}

function mockResponse() {
  const sent: { status: number; body: unknown } = { status: 0, body: undefined };
  const res = {
    status(code: number) {
      sent.status = code;
      return this;
    },
    json(payload: unknown) {
      sent.body = payload;
      return this;
    },
  };
  return { res, sent };
}

function request(overrides: Record<string, unknown>) {
  const url = (overrides.originalUrl as string) ?? '/';
  return {
    method: 'GET',
    path: url.split('?')[0],
    originalUrl: url,
    url,
    headers: {},
    query: {},
    body: undefined,
    conduit: {},
    ...overrides,
  };
}

async function runAdmin(
  env: string,
  overrides: Record<string, unknown>,
  handshake = false,
) {
  const req = request(overrides);
  if (handshake) markSocketHandshake(req);
  const mock = mockResponse();
  let passed = false;
  await getAdminMiddleware(configManager(env))(req as never, mock.res as never, () => {
    passed = true;
  });
  return { passed, status: mock.sent.status };
}

async function runAuth(env: string, req: Record<string, unknown>) {
  ConfigController.getInstance().config = { auth: { tokenSecret: SECRET } };
  const mock = mockResponse();
  let passed = false;
  await getAuthMiddleware({} as never, configManager(env))(
    request(req) as never,
    mock.res as never,
    () => {
      passed = true;
    },
  );
  return { passed, status: mock.sent.status };
}

describe('admin master key middleware', () => {
  process.env.MASTER_KEY = MASTER_KEY;

  it('skips the master key for the GraphQL explorer page in development', async () => {
    const result = await runAdmin('development', { originalUrl: '/graphql' });
    assert.equal(result.passed, true);
  });

  it('requires the master key for a GraphQL query in the URL in development', async () => {
    const result = await runAdmin('development', {
      originalUrl: '/graphql?query=%7BgetStateExport%7Bconfigs%7D%7D',
      query: { query: '{getStateExport{configs}}' },
    });
    assert.equal(result.passed, false);
    assert.notEqual(result.status, 0);
  });

  it('does not treat other paths sharing the prefix as GraphQL', async () => {
    const result = await runAdmin('development', { originalUrl: '/graphqlx' });
    assert.equal(result.passed, false);
  });

  it('requires the master key for an unmarked polling request with a Bearer token', async () => {
    const result = await runAdmin('production', {
      originalUrl: '/admins/?EIO=4&transport=polling',
      headers: { authorization: 'Bearer x' },
    });
    assert.equal(result.passed, false);
  });

  it('skips the master key for a marked socket handshake with a Bearer token', async () => {
    const result = await runAdmin(
      'production',
      {
        originalUrl: '/admins/?EIO=4&transport=polling',
        headers: { authorization: 'Bearer x' },
      },
      true,
    );
    assert.equal(result.passed, true);
  });
});

describe('admin authentication middleware request exclusions', () => {
  it('does not exclude a GET whose URL query is privileged but whose body is public', async () => {
    const result = await runAuth('production', {
      originalUrl: '/graphql?query=%7BgetStateExport%7Bconfigs%7D%7D',
      query: { query: '{getStateExport{configs}}' },
      body: { query: '{getReady}' },
    });
    assert.equal(result.passed, false);
  });

  it('excludes a public GraphQL POST', async () => {
    const result = await runAuth('production', {
      method: 'POST',
      originalUrl: '/graphql',
      body: { query: '{getReady}' },
    });
    assert.equal(result.passed, true);
  });

  it('does not exclude batched or repeated GraphQL queries', async () => {
    const batched = await runAuth('production', {
      method: 'POST',
      originalUrl: '/graphql',
      body: [{ query: '{getReady}' }],
    });
    assert.equal(batched.passed, false);
    const repeated = await runAuth('production', {
      originalUrl: '/graphql?query=a&query=b',
      query: { query: ['{getReady}', '{getStateExport{configs}}'] },
    });
    assert.equal(repeated.passed, false);
  });

  it('does not treat a path sharing the GraphQL prefix as GraphQL', async () => {
    const result = await runAuth('production', {
      method: 'POST',
      originalUrl: '/graphqlx',
      body: { query: '{getReady}' },
    });
    assert.equal(result.passed, false);
  });
});

describe('GraphQL explorer page', () => {
  it('is excluded from admin authentication in development', async () => {
    const result = await runAuth('development', { originalUrl: '/graphql' });
    assert.equal(result.passed, true);
  });

  it('is not excluded in production', async () => {
    const result = await runAuth('production', { originalUrl: '/graphql' });
    assert.equal(result.passed, false);
  });

  it('does not exclude a query or a longer path in development', async () => {
    const withQuery = await runAuth('development', {
      originalUrl: '/graphql?query=%7BgetStateExport%7Bconfigs%7D%7D',
      query: { query: '{getStateExport{configs}}' },
    });
    assert.equal(withQuery.passed, false);
    const other = await runAuth('development', { originalUrl: '/graphqlx' });
    assert.equal(other.passed, false);
  });
});

describe('admin token version', () => {
  const admin = { _id: 'a1', username: 'admin' };

  async function runWithToken(tv: number | undefined, tokenVersion?: number) {
    const claims: Record<string, unknown> = { id: 'a1' };
    if (tv !== undefined) claims.tv = tv;
    const token = jwt.sign(claims, SECRET, { algorithm: 'HS256' });
    Admin.getInstance = () => ({
      findOne: async () => ({ ...admin, tokenVersion }),
    });
    return runAuth('production', {
      originalUrl: '/admins/me',
      path: '/admins/me',
      headers: { authorization: `Bearer ${token}` },
    });
  }

  it('rejects a token issued for an earlier token version', async () => {
    const result = await runWithToken(0, 1);
    assert.equal(result.passed, false);
    assert.equal(result.status, 401);
  });

  it('rejects a token carrying a version the admin has not reached', async () => {
    const result = await runWithToken(2, 1);
    assert.equal(result.passed, false);
  });

  it('accepts a token with the current token version', async () => {
    const result = await runWithToken(3, 3);
    assert.equal(result.passed, true);
  });

  it('treats a missing version as 0 on both sides', async () => {
    assert.equal((await runWithToken(undefined, undefined)).passed, true);
    assert.equal((await runWithToken(undefined, 0)).passed, true);
    assert.equal((await runWithToken(0, undefined)).passed, true);
  });
});

describe('requests while the core config is missing from Redis', () => {
  const missing = { get: async () => null };
  const throwing = {
    get: async () => {
      throw new Error('Connection is closed.');
    },
  };

  it('answers /live and /ready without reading the config', async () => {
    let reads = 0;
    const counting = {
      get: async () => {
        reads++;
        return null;
      },
    };
    for (const url of ['/live', '/ready']) {
      const mock = mockResponse();
      let passed = false;
      await getAuthMiddleware({} as never, counting)(
        request({ originalUrl: url }) as never,
        mock.res as never,
        () => {
          passed = true;
        },
      );
      assert.equal(passed, true);
    }
    assert.equal(reads, 0);
  });

  it('treats a missing core config as production instead of failing', async () => {
    ConfigController.getInstance().config = { auth: { tokenSecret: SECRET } };
    for (const manager of [missing, throwing]) {
      const mock = mockResponse();
      let passed = false;
      await getAuthMiddleware({} as never, manager as never)(
        request({ originalUrl: '/swagger' }) as never,
        mock.res as never,
        () => {
          passed = true;
        },
      );
      // not development: no bypass, the missing token is answered normally
      assert.equal(passed, false);
      assert.equal(mock.sent.status, 401);
    }
  });

  it('uses the request-path reader when the config manager has one', async () => {
    const manager = {
      get: async () => null,
      getForRequest: async () => ({ env: 'development' }),
    };
    const result = await getAdminMiddleware(manager)(
      request({ originalUrl: '/swagger' }) as never,
      mockResponse().res as never,
      () => {},
    );
    assert.equal(result, undefined);
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { NextFunction, Response } from 'express';
import type { ConduitRequest } from '@conduitplatform/hermes';
import './resolveTsSources.ts';

const { admitAdmin } = await import('../src/admin/utils/admitAdmin.ts');

type Admin = Parameters<typeof admitAdmin>[0];

function admin(passwordChangeRequired?: boolean) {
  return { _id: 'a1', username: 'admin', passwordChangeRequired } as Admin;
}

function request(method: string, path: string, body: { query?: string } = {}) {
  return { method, path, originalUrl: path, body, conduit: {} } as ConduitRequest;
}

function attempt(target: Admin, req: ConduitRequest, method: 'jwt' | 'apiToken' = 'jwt') {
  const sent: { status?: number; body?: unknown } = {};
  const res = {
    status(code: number) {
      sent.status = code;
      return this;
    },
    json(body: unknown) {
      sent.body = body;
      return this;
    },
  } as unknown as Response;
  let nextCalls = 0;
  const next: NextFunction = () => {
    nextCalls++;
  };
  const admitted = admitAdmin(target, req, res, next, method);
  return {
    admitted,
    sent,
    nextCalls,
    admin: req.conduit?.admin,
    authMethod: req.conduit?.adminAuthMethod,
  };
}

describe('admitting an authenticated admin', () => {
  it('rejects an admin that must change their password with a 403', () => {
    const result = attempt(admin(true), request('GET', '/admins'));
    assert.equal(result.admitted, false);
    assert.equal(result.nextCalls, 0);
    assert.equal(result.admin, undefined);
    assert.equal(result.sent.status, 403);
    assert.deepEqual(result.sent.body, {
      name: 'FORBIDDEN',
      status: 403,
      message: 'Password change required',
      conduitCode: 'ADMIN_PASSWORD_CHANGE_REQUIRED',
    });
  });

  it('rejects blocked GraphQL operations for such an admin', () => {
    const result = attempt(
      admin(true),
      request('POST', '/graphql', { query: 'query { getAdmins { count } }' }),
    );
    assert.equal(result.admitted, false);
    assert.equal(result.nextCalls, 0);
    assert.equal(result.sent.status, 403);
  });

  it('lets such an admin change their password', () => {
    const target = admin(true);
    const result = attempt(target, request('PUT', '/change-password'));
    assert.equal(result.admitted, true);
    assert.equal(result.nextCalls, 1);
    assert.equal(result.admin, target);
    assert.deepEqual(result.sent, {});
  });

  it('lets such an admin change their password over GraphQL', () => {
    const result = attempt(
      admin(true),
      request('POST', '/graphql', {
        query:
          'mutation { putChangepassword(params: { oldPassword: "a", newPassword: "b" }) { message } }',
      }),
    );
    assert.equal(result.admitted, true);
    assert.equal(result.nextCalls, 1);
  });

  it('lets other admins through', () => {
    for (const flag of [undefined, false]) {
      const target = admin(flag);
      const result = attempt(target, request('GET', '/admins'));
      assert.equal(result.admitted, true);
      assert.equal(result.nextCalls, 1);
      assert.equal(result.admin, target);
      assert.deepEqual(result.sent, {});
    }
  });

  it('records how the admin authenticated', () => {
    const viaJwt = attempt(admin(false), request('GET', '/admins'), 'jwt');
    assert.equal(viaJwt.authMethod, 'jwt');
    const viaToken = attempt(admin(false), request('GET', '/admins'), 'apiToken');
    assert.equal(viaToken.authMethod, 'apiToken');
  });

  it('does not record an auth method for a rejected admin', () => {
    const result = attempt(admin(true), request('GET', '/admins'), 'jwt');
    assert.equal(result.authMethod, undefined);
  });
});

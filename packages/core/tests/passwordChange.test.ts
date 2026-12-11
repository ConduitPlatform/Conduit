import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Response } from 'express';
import { status } from '@grpc/grpc-js';
import './resolveTsSources.ts';

const { errors } = await import('../src/errors.ts');
const { sendError } = await import('../src/admin/utils/errorResponse.ts');
const { graphQlRootFields, isAllowedDuringPasswordChange } =
  await import('../src/admin/utils/passwordChange.ts');

function rest(method: string, path: string) {
  return { method, path, originalUrl: path, body: {} };
}

function graphql(query: string) {
  return { method: 'POST', path: '/graphql', originalUrl: '/graphql', body: { query } };
}

describe('requests allowed while a password change is pending', () => {
  it('allows completing 2FA, changing the password and reading the current admin', () => {
    assert.equal(isAllowedDuringPasswordChange(rest('POST', '/verify-twofa')), true);
    assert.equal(isAllowedDuringPasswordChange(rest('PUT', '/change-password')), true);
    assert.equal(isAllowedDuringPasswordChange(rest('GET', '/admins/me')), true);
  });

  it('blocks everything else over REST', () => {
    assert.equal(isAllowedDuringPasswordChange(rest('GET', '/admins')), false);
    assert.equal(isAllowedDuringPasswordChange(rest('GET', '/admins/a1')), false);
    assert.equal(isAllowedDuringPasswordChange(rest('POST', '/admins')), false);
    assert.equal(isAllowedDuringPasswordChange(rest('POST', '/change-password')), false);
    assert.equal(
      isAllowedDuringPasswordChange(rest('PATCH', '/admins/a1/change-password')),
      false,
    );
    assert.equal(isAllowedDuringPasswordChange(rest('POST', '/api-tokens')), false);
    assert.equal(isAllowedDuringPasswordChange(rest('GET', '/realtime/ticket')), false);
    assert.equal(isAllowedDuringPasswordChange(rest('GET', '/config/core')), false);
  });

  it('allows the matching GraphQL operations', () => {
    const changePassword =
      'mutation { putChangepassword(params: { oldPassword: "a", newPassword: "b" }) { message } }';
    assert.equal(isAllowedDuringPasswordChange(graphql(changePassword)), true);
    assert.equal(
      isAllowedDuringPasswordChange(
        graphql('mutation { postVerifytwofa(params: { code: "1" }) { token } }'),
      ),
      true,
    );
    assert.equal(
      isAllowedDuringPasswordChange(
        graphql('query { getAdminsId(id: "me") { username } }'),
      ),
      true,
    );
    assert.equal(
      isAllowedDuringPasswordChange(
        graphql('query { me: getAdminsId(id: "me") { username } }'),
      ),
      true,
    );
  });

  it('blocks other GraphQL operations', () => {
    const blocked = [
      'query { getAdmins { admins { username } } }',
      'query { getAdminsId(id: "a1") { username } }',
      'query ($id: String!) { getAdminsId(id: $id) { username } }',
      'query { getAdminsId { username } }',
      'query { getAdminsId(id: "me") { username } getAdmins { count } }',
      'query { putChangepassword: getAdmins { count } }',
      'query A { getAdminsId(id: "me") { username } } query B { getAdmins { count } }',
      'query { ...F } fragment F on Query { getAdmins { count } }',
      'query { ... on Query { getAdmins { count } } }',
      '{ __typename }',
    ];
    for (const query of blocked) {
      assert.equal(isAllowedDuringPasswordChange(graphql(query)), false, query);
    }
    assert.equal(
      isAllowedDuringPasswordChange({
        method: 'POST',
        path: '/graphql',
        originalUrl: '/graphql',
        body: {},
      }),
      false,
    );
  });
});

describe('GraphQL requests during a pending password change', () => {
  const allowed =
    'mutation { putChangepassword(params: { oldPassword: "a", newPassword: "b" }) { message } }';

  it('reads the document of a GET from the URL', () => {
    assert.equal(
      isAllowedDuringPasswordChange({
        method: 'GET',
        path: '/graphql',
        originalUrl: '/graphql',
        query: { query: 'query { getAdminsId(id: "me") { username } }' },
        body: {},
      }),
      true,
    );
  });

  it('denies a GET whose body differs from the URL document', () => {
    assert.equal(
      isAllowedDuringPasswordChange({
        method: 'GET',
        path: '/graphql',
        originalUrl: '/graphql?query=x',
        query: { query: 'query { getAdmins { count } }' },
        body: { query: allowed },
      }),
      false,
    );
  });

  it('denies batched bodies and unrelated paths sharing the prefix', () => {
    assert.equal(
      isAllowedDuringPasswordChange({
        method: 'POST',
        path: '/graphql',
        originalUrl: '/graphql',
        body: [{ query: allowed }],
      }),
      false,
    );
    assert.equal(
      isAllowedDuringPasswordChange({
        method: 'POST',
        path: '/graphqlx',
        originalUrl: '/graphqlx',
        body: { query: allowed },
      }),
      false,
    );
  });
});

describe('graphQlRootFields', () => {
  it('lists the root fields of every operation', () => {
    const fields = graphQlRootFields('query A { getReady } query B { alias: getLive }');
    assert.deepEqual(
      fields?.map(field => field.name),
      ['getReady', 'getLive'],
    );
  });

  it('ignores fragments used below the root', () => {
    const fields = graphQlRootFields(
      'query IntrospectionQuery { __schema { ...S } } fragment S on __Schema { description }',
    );
    assert.deepEqual(
      fields?.map(field => field.name),
      ['__schema'],
    );
  });

  it('gives up on fragments at the root', () => {
    assert.equal(
      graphQlRootFields(
        'query { ...getReady } fragment getReady on Query { getAdmins { count } }',
      ),
      null,
    );
  });
});

describe('password change required error', () => {
  it('is sent as a 403 with its conduitCode', () => {
    assert.equal(
      errors.ADMIN_PASSWORD_CHANGE_REQUIRED.grpcCode,
      status.PERMISSION_DENIED,
    );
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

    sendError(res, errors.ADMIN_PASSWORD_CHANGE_REQUIRED);

    assert.equal(sent.status, 403);
    assert.deepEqual(sent.body, {
      name: 'FORBIDDEN',
      status: 403,
      message: 'Password change required',
      conduitCode: 'ADMIN_PASSWORD_CHANGE_REQUIRED',
    });
  });

  it('rejects reusing the old password as a bad request', () => {
    assert.equal(errors.NEW_PASSWORD_SAME_AS_OLD.grpcCode, status.INVALID_ARGUMENT);
  });
});

import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteOptions,
  ConduitRouteReturnDefinition,
} from '@conduitplatform/grpc-sdk';
import { ConduitRoute } from '../classes/index.js';
import { GraphQLController } from './GraphQL.js';

const fakeSdk = {
  waitForExistence: () => new Promise(() => {}),
  bus: { subscribe: () => {} },
} as unknown as ConduitGrpcSdk;

const register = (
  controller: GraphQLController,
  path: string,
  options: object,
  returns: object | string = 'String',
) =>
  controller.registerConduitRoute(
    new ConduitRoute(
      { path, action: ConduitRouteActions.GET, ...options } as ConduitRouteOptions,
      new ConduitRouteReturnDefinition(`GET${path.slice(1)}`, returns as any),
      async () => ({}) as any,
    ),
  );

describe('GraphQL schema of routes that cannot be expressed in it', () => {
  it('has no brackets for routes without parameters', t => {
    const controller = new GraphQLController(fakeSdk);
    t.after(() => controller.shutDown());
    for (const [i, params] of [{}, []].entries()) {
      register(controller, `/query${i}`, { queryParams: params });
      register(controller, `/url${i}`, { urlParams: params });
      const action = ConduitRouteActions.POST;
      register(controller, `/body${i}`, { bodyParams: params, action });
    }
    controller.refreshGQLServer();
    assert.equal(Object.keys(controller.resolvers.Query).length, 4);
    assert.equal(Object.keys(controller.resolvers.Mutation).length, 2);
  });

  it('leaves out an invalid route and keeps the others', t => {
    const warn = mock.fn();
    t.mock.getter(ConduitGrpcSdk, 'Logger', () => ({ warn, error: warn }) as any);
    const controller = new GraphQLController(fakeSdk);
    t.after(() => controller.shutDown());
    register(controller, '/before', {});
    const list = { result: [{ tags: ['String'] }], count: 'Number' };
    register(controller, '/bad', { queryParams: { 'a b': 'String' } }, list);
    register(controller, '/worse', {}, { 'x-y': { type: 'JSON' } });
    register(controller, '/empty', { queryParams: { ids: [] } });
    register(controller, '/after', { queryParams: { a: 'String' } });
    controller.refreshGQLServer();
    assert.deepEqual(Object.keys(controller.resolvers.Query), ['getBefore', 'getAfter']);
    assert.deepEqual(
      warn.mock.calls.map(call => /^GET \/(\w+) is not/.exec(call.arguments[0])?.[1]),
      ['bad', 'worse', 'empty'],
    );
  });
});

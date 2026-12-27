// Serves the generated routes of schemas over REST and GraphQL, on the real router and
// without the gRPC transport between it and the database module.
import type { Indexable } from '@conduitplatform/grpc-sdk';
import type { PopulatedCustomEndpoint } from '../../../interfaces/index.js';
import type { AnyAdapter } from './moduleDatabase.js';

/** The header `x-user` has the id of the user who sends a request. */
export async function createClientRouter(
  adapter: AnyAdapter,
  names: string[],
  isServed: (route: Indexable) => boolean = () => true,
  endpoints: PopulatedCustomEndpoint[] = [],
) {
  const { CmsHandlers } = await import('../../../handlers/cms/crud.handler.js');
  const { sortAndConstructRoutes } = await import('../../../controllers/cms/utils.js');
  const hermes = await import('../../../../../../libraries/hermes/dist/index.js');
  const { TypeRegistry } =
    await import('../../../../../../libraries/hermes/dist/classes/index.js');
  const schemas = Object.fromEntries(
    names.map(name => [name, adapter.models[name].originalSchema]),
  );
  const routes = sortAndConstructRoutes(
    JSON.parse(JSON.stringify(schemas)),
    new CmsHandlers({} as any, adapter),
    { registered: [], getCollectionName: s => adapter.getCollectionName(s as any) },
  );
  const { CustomEndpointHandler } =
    await import('../../../handlers/CustomEndpoints/customEndpoint.handler.js');
  const { createCustomEndpointRoute } =
    await import('../../../controllers/customEndpoints/utils.js');
  const custom = new CustomEndpointHandler(adapter);
  for (const endpoint of endpoints) {
    routes.push(
      createCustomEndpointRoute(endpoint, async call =>
        custom.entryPoint(call, endpoint.name),
      ),
    );
    CustomEndpointHandler.addNewCustomOperationControl(endpoint);
  }
  const redis = { incr: async () => 1, expire: async () => 1, disconnect() {} };
  const router: any = new hermes.ConduitRoutingController(0, 0, '', {
    redisManager: { getClient: () => redis, getUnprefixedClient: () => redis },
    bus: { subscribe: () => {} },
    state: { getKey: async () => null, setKey: async () => {} },
    waitForExistence: () => new Promise<void>(() => {}),
  } as any);
  router.initRest();
  router.initGraphQL();
  router.registerLocalMiddleware('authMiddleware', async ({ headers }: any) => ({
    user: { _id: headers['x-user'] },
  }));
  for (const route of routes as any[]) {
    if (!isServed(route)) continue;
    const { input, returnType, handler } = route;
    router.registerConduitRoute(
      new hermes.ConduitRoute(
        JSON.parse(JSON.stringify(input)),
        returnType,
        async (request: any) => ({
          result: JSON.stringify(await handler({ request } as any)),
        }),
      ),
    );
  }
  // what the router gets from the database module
  const types = (TypeRegistry.getInstance() as any).schemaTypes;
  for (const [name, { originalSchema }] of Object.entries(adapter.models)) {
    types.set(name, { fields: originalSchema.fields });
  }
  router._restRouter._refreshRouter();
  router._graphQLRouter._refreshRouter();
  router._graphQLRouter.refreshGQLServer();
  if (!router.server.listening) {
    await new Promise(resolve => router.server.once('listening', resolve));
  }
  for (let i = 0; i < 200 && !router._graphQLRouter._apollo; i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return {
    router,
    port: router.server.address().port as number,
    async close() {
      router._restRouter.shutDown();
      router._graphQLRouter.shutDown();
      router.server.closeAllConnections();
      await new Promise(resolve => router.server.close(resolve));
    },
  };
}

export type ClientRouter = Awaited<ReturnType<typeof createClientRouter>>;

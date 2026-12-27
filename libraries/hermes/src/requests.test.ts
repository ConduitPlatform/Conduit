import assert from 'node:assert/strict';
import { get } from 'node:http';
import { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteReturnDefinition,
} from '@conduitplatform/grpc-sdk';
import { ConduitRoute } from './classes/index.js';
import { ConduitMiddleware } from './interfaces/index.js';
import { ConduitRoutingController } from './index.js';
import { clientError } from './utils/errors.js';

const path = '/mod/items';
const action = ConduitRouteActions.GET;

describe('requests to a route', () => {
  let router: ConduitRoutingController;

  beforeEach(async () => {
    const log = () => {};
    (ConduitGrpcSdk as any)._Logger = {
      ...{ log, info: log, warn: log, error: log, winston: { log } },
    };
    router = new ConduitRoutingController(0, 0, '', {
      bus: { subscribe: () => {} },
      waitForExistence: () => new Promise(() => {}),
    } as unknown as ConduitGrpcSdk);
    router.initRest();
    router.initGraphQL();
    if (!router.server.listening) {
      await new Promise(resolve => router.server.once('listening', resolve));
    }
  });
  afterEach(() => {
    router.stopRest();
    router.stopGraphQL();
    router.server.close();
  });

  const register = (handler: () => Promise<any>, description?: string) =>
    router.registerConduitRoute(
      new ConduitRoute(
        { path, action, description },
        new ConduitRouteReturnDefinition('Items', 'String'),
        handler,
      ),
    );

  const rest = () =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const { port } = router.server.address() as AddressInfo;
      get(`http://127.0.0.1:${port}${path}`, { agent: false }, res => {
        let body = '';
        res.on('data', chunk => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode!, body }));
      }).on('error', reject);
    });

  /** Runs the resolver of the only query, whose fields play no part here. */
  const graphQl = async (): Promise<any> => {
    const controller = (router as any)._graphQLRouter;
    controller.shouldPopulate = (args: object) => args;
    const [query] = Object.values<any>(controller.resolvers.Query);
    return query({}, {}, { headers: {}, context: {} });
  };

  it('checks the current middlewares before the routers are refreshed', async () => {
    register(async () => 'open');
    assert.equal((await rest()).status, 200);
    assert.deepEqual(await graphQl(), { result: 'open' });
    // a new release of the module, and an admin adds a middleware right after
    register(async () => 'open', 'changed');
    router.patchRouteMiddlewares({ path, action, middlewares: ['notRegistered'] });
    assert.equal((await rest()).status, 500);
    await assert.rejects(graphQl());
  });

  it('keeps the operations of a GraphQL request apart', async () => {
    const seen: string[] = [];
    const add = (action: ConduitRouteActions, name: string, middlewares: string[]) =>
      router.registerConduitRoute(
        new ConduitRoute(
          { path: `/${name}`, action, middlewares, cacheControl: 'public, max-age=60' },
          new ConduitRouteReturnDefinition(`Of${name}`, 'String'),
          async ({ path, context }: any) => {
            await new Promise(resolve => setTimeout(resolve, 5));
            seen.push(path);
            return `${path} ${Object.keys(context)}`;
          },
        ),
      );
    router.registerRouteMiddleware(
      new ConduitMiddleware({ path: '/' }, 'adds', async () => ({
        result: '{"secret":true}',
      })),
      'module',
    );
    add(ConduitRouteActions.GET, 'one', []);
    add(ConduitRouteActions.GET, 'two', ['adds']);
    add(ConduitRouteActions.GET, 'three', []);
    add(ConduitRouteActions.POST, 'four', []);
    const controller = (router as any)._graphQLRouter;
    controller.shouldPopulate = (args: object) => args;
    const cache = new Map<string, string>();
    controller.storeInCache = (key: string, value: unknown) =>
      cache.set(key, JSON.stringify(value));
    controller.findInCache = async (key: string) => cache.get(key) ?? null;
    const info = { cacheControl: { setCacheHint: () => {} } };
    const expected = ['/one ', '/two secret', '/three ', '/four '];
    // the second time from the cache
    for (let request = 0; request < 2; request++) {
      const shared = { headers: {}, context: {} };
      const { Query, Mutation } = controller.resolvers;
      const operations = [...Object.values<any>(Query), ...Object.values<any>(Mutation)];
      const answers = await Promise.all(operations.map(run => run({}, {}, shared, info)));
      assert.deepEqual(
        answers.map(({ result }) => result),
        expected,
      );
    }
    assert.equal(cache.size, 3);
    assert.equal(seen.length, 5);
  });

  it('does not tell where a module that is down runs', async () => {
    const address = '10.0.0.7:55152';
    const down = (code: number, details: string) =>
      Object.assign(new Error(details), { code, details });
    for (const [code, details, message] of [
      [14, `connect ECONNREFUSED ${address}`, 'Service temporarily unavailable'],
      [4, `Deadline exceeded, remote_addr=${address}`, 'The request took too long'],
      [13, `Received RST_STREAM from ${address}`, 'Something went wrong'],
      [13, 'Title is too long', 'Title is too long'],
      [5, 'No item at 10.0.0.7', 'No item at 10.0.0.7'],
    ] as const) {
      const err = down(code, details);
      register(async () => Promise.reject(err), details);
      (router as any)._restRouter._refreshRouter();
      (router as any)._graphQLRouter._refreshRouter();
      assert.equal(JSON.parse((await rest()).body).message, message);
      await assert.rejects(graphQl(), { message });
      const sent = clientError(err);
      assert.deepEqual([sent.message, sent.code, sent.details], [message, code, message]);
    }
    const other = new Error('denied');
    assert.equal(clientError(other), other);
  });
});

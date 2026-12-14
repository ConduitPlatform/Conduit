import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  IConduitLogger,
  ParsedRouterRequest,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import { isNil } from 'lodash-es';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import ConduitDefaultRouter from '../Router.js';
import { RouteT } from '@conduitplatform/hermes';

export class RouterAdmin {
  constructor(
    private readonly grpcSdk: ConduitGrpcSdk,
    private readonly router: ConduitDefaultRouter,
  ) {}

  async getMiddlewares(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { sortByName } = call.request.params;
    let response: string[] = [];
    const module = this.router.getGrpcRoutes();
    Object.keys(module).forEach((url: string) => {
      module[url].forEach((item: any) => {
        if (
          item.returns == null &&
          !isNil(item.grpcFunction) &&
          item.grpcFunction !== ''
        ) {
          response.push(item.grpcFunction);
        }
      });
    });
    if (!isNil(sortByName)) {
      if (sortByName) response = response.sort((a, b) => a.localeCompare(b));
      else response = response.sort((a, b) => b.localeCompare(a));
    }
    return Array.from(new Set(response));
  }

  async getRouteMiddlewares(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { path, action } = call.request.params;
    if (!(action in ConduitRouteActions)) {
      throw new ModuleError(errors.INVALID_ROUTE_ACTION);
    }
    const { url, routeIndex } = this.router.findGrpcRoute(path, action);
    const route = this.router.getGrpcRoute(url, routeIndex);
    if (!route) {
      throw new ModuleError(errors.GRPC_ROUTE_NOT_FOUND);
    }
    return { middlewares: route.options.middlewares };
  }

  async patchRouteMiddlewares(
    call: ParsedRouterRequest,
  ): Promise<UnparsedRouterResponse> {
    const { path, action, middlewares } = call.request.params;
    if (!(action in ConduitRouteActions)) {
      throw new ModuleError(errors.INVALID_ROUTE_ACTION);
    }
    const result = await this.router
      ._patchRouteMiddlewares(path, action, middlewares)
      .catch(ModuleError.rethrow(errors.MIDDLEWARE_PATCH_FAILED));
    if (result?.kept.length) {
      return `Middleware patched: ${result.kept.join(', ')} stays on the route (declared by its module); chain: ${result.chain.join(', ')}`;
    }
    return 'Middleware patched successfully';
  }

  async getRoutes(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const response: { [key: string]: any } = {};
    const module = this.router.getGrpcRoutes();
    (ConduitGrpcSdk.Logger as IConduitLogger).logObject(module);

    Object.keys(module).forEach((url: string) => {
      //get module name by taking the first string before the second slash
      const moduleName = module[url][0].options.path.split('/')[1];
      response[moduleName] = {
        moduleUrl: url,
        routes: {},
        socketRoutes: {},
        middlewares: {},
      };
      module[url].forEach(item => {
        if ((<RouteT>item).grpcFunction && (<RouteT>item).returns) {
          response[moduleName].routes[(<RouteT>item).grpcFunction] = {
            action: item.options.action,
            path: item.options.path,
            description: item.options.description,
            middlewares: item.options.middlewares,
            handler: (<RouteT>item).grpcFunction,
          };
        } else if ((<RouteT>item).grpcFunction && !(<RouteT>item).returns) {
          response[moduleName].middlewares[(<RouteT>item).grpcFunction] = {
            action: item.options.action,
            path: item.options.path,
            description: item.options.description,
            handler: (<RouteT>item).grpcFunction,
          };
        } else if ((item as any).events) {
          const eventObject = JSON.parse((item as any).events);
          response[moduleName].socketRoutes[item.options.path] = {};
          Object.keys(eventObject).forEach((event: string) => {
            response[moduleName].socketRoutes[item.options.path][event] = {
              action: item.options.action,
              description: item.options.description,
              middlewares: item.options.middlewares,
              handler: eventObject[event].handler,
            };
          });
        }
      });
    });
    return response;
  }
}

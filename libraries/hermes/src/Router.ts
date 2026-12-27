import { NextFunction, Request, Response, Router } from 'express';
import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteParameters,
  GrpcError,
  Indexable,
} from '@conduitplatform/grpc-sdk';
import { status } from '@grpc/grpc-js';
import { ConduitMiddleware, MiddlewarePatch } from './interfaces/index.js';
import { ConduitRoute } from './classes/index.js';
import ObjectHash from 'object-hash';

export abstract class ConduitRouter {
  protected _expressRouter?: Router;
  protected _middlewares?: { [field: string]: ConduitMiddleware };
  protected _registeredRoutes: Map<string, ConduitRoute>;
  private _middlewareOwners: Map<string, string>;
  private _refreshTimeout: NodeJS.Timeout | null = null;

  protected constructor(private readonly grpcSdk: ConduitGrpcSdk) {
    this._registeredRoutes = new Map();
    this._middlewareOwners = new Map();
  }

  createRouter() {
    this._expressRouter = Router();
  }

  shutDown() {
    if (this._refreshTimeout) {
      clearTimeout(this._refreshTimeout);
    }
    if (this._expressRouter) {
      delete this._expressRouter;
    }
    if (this._middlewares) {
      delete this._middlewares;
    }
    this._registeredRoutes.clear();
  }

  protected abstract _refreshRouter(): void;

  refreshRouter() {
    this.scheduleRouterRefresh();
  }

  cleanupRoutes(routes: { action: string; path: string }[]) {
    const newRegisteredRoutes: Map<string, ConduitRoute> = new Map();
    routes.forEach(route => {
      const key = `${route.action}-${route.path}`;
      if (this._registeredRoutes.has(key)) {
        newRegisteredRoutes.set(key, this._registeredRoutes.get(key)!);
      }
    });

    this._registeredRoutes.clear();
    this._registeredRoutes = newRegisteredRoutes;
    this.refreshRouter();
  }

  handleRequest(req: Request, res: Response, next: NextFunction): void {
    this._expressRouter!(req, res, next);
  }

  protected findInCache(hashKey: string) {
    return this.grpcSdk.state!.getKey('hash-' + hashKey);
  }

  // age is in seconds
  protected storeInCache(hashKey: string, data: Indexable, age: number) {
    // best effort: cache writes may fail
    this.grpcSdk
      .state!.setKey('hash-' + hashKey, JSON.stringify(data), age * 1000)
      .catch((err: Error) =>
        ConduitGrpcSdk.Logger.warn(
          `Could not store response cache entry: ${err.message}`,
        ),
      );
  }

  registerMiddleware(middleware: ConduitMiddleware, moduleUrl: string) {
    if (!this._middlewares) {
      this._middlewares = {};
    }
    this._middlewares[middleware.name] = middleware;
    this._middlewareOwners.set(middleware.name, moduleUrl);
  }

  hasMiddleware(name: string) {
    return this._middlewares?.hasOwnProperty(name) ?? false;
  }

  /**
   * The middlewares of a route as registered last. A router built before that holds the
   * route it replaced until its refresh, which patches do not reach.
   */
  protected currentMiddlewares(route: ConduitRoute) {
    const registered = this._registeredRoutes.get(
      `${route.input.action}-${route.input.path}`,
    );
    return (registered ?? route).input.middlewares;
  }

  async checkMiddlewares(params: ConduitRouteParameters, middlewares?: string[]) {
    let primaryPromise = Promise.resolve();
    middlewares?.forEach(m => {
      const middleware = m.split('?')[0];
      if (!this._middlewares?.hasOwnProperty(middleware)) {
        // Chained: replacing the promise would leave an earlier rejection unhandled, which
        // stops the process.
        primaryPromise = primaryPromise.then(() =>
          Promise.reject('Middleware does not exist'),
        );
      } else {
        primaryPromise = primaryPromise.then(() => {
          return this._middlewares![middleware].executeRequest.bind(
            this._middlewares![middleware],
          )(params)
            .then(p => {
              if (p.result) {
                Object.assign(
                  params.context as Record<string, unknown>,
                  JSON.parse(p.result),
                );
              }
            })
            .catch((err: Error) => {
              if (!m.includes('?')) throw err;
            });
        });
      }
    });
    return primaryPromise;
  }

  scheduleRouterRefresh() {
    if (this._refreshTimeout) {
      clearTimeout(this._refreshTimeout);
      this._refreshTimeout = null;
    }
    this._refreshTimeout = setTimeout(() => {
      try {
        this._refreshRouter();
      } catch (err) {
        ConduitGrpcSdk.Logger.error(err as Error);
      }
      this._refreshTimeout = null;
    }, 3000);
  }

  routeChanged(route: ConduitRoute) {
    const routeKey = `${route.input.action}-${route.input.path}`;
    if (this._registeredRoutes.has(routeKey)) {
      return (
        ObjectHash.sha1(route) !== ObjectHash.sha1(this._registeredRoutes.get(routeKey)!)
      );
    } else {
      return true;
    }
  }

  patchRouteMiddlewares(patch: MiddlewarePatch) {
    const { path, action, middlewares } = patch;
    const [key, route] = this.findRoute(path, action);
    route.input.middlewares = middlewares;
    this._registeredRoutes.set(key, route);
    const routes: { action: string; path: string }[] = [];
    for (const conduitRoute of this._registeredRoutes.values()) {
      routes.push({ action: conduitRoute.input.action, path: conduitRoute.input.path });
    }
    this.cleanupRoutes(routes);
  }

  filterMiddlewaresPatch(
    routeMiddlewares: string[],
    patchMiddlewares: string[],
    moduleUrl: string,
  ) {
    const injected = patchMiddlewares.filter(m => !routeMiddlewares.includes(m));
    const removed = routeMiddlewares.filter(m => !patchMiddlewares.includes(m));
    injected.forEach(m => {
      if (!this._middlewares || !this._middlewares[m]) {
        throw new GrpcError(status.NOT_FOUND, 'Middleware not registered');
      }
    });
    removed.forEach(m => {
      if (this._middlewareOwners.get(m) !== moduleUrl) {
        throw new GrpcError(status.PERMISSION_DENIED, `Removal of ${m} not allowed`);
      }
    });
    return [injected, removed];
  }

  protected findRoute(path: string, action: ConduitRouteActions): [string, ConduitRoute] {
    const key = `${action}-${path}`;
    const exists = this._registeredRoutes.has(key);
    if (!exists) {
      throw new GrpcError(status.NOT_FOUND, 'Route not found');
    }
    return [key, this._registeredRoutes.get(key)!];
  }
}

import { NextFunction, Request, Response, Router } from 'express';
import {
  ConduitError,
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteOptions,
  ConduitRouteParameters,
  GrpcError,
  Indexable,
  TYPE,
} from '@conduitplatform/grpc-sdk';
import { status } from '@grpc/grpc-js';
import type { Cluster, Redis } from 'ioredis';
import { ConduitMiddleware, MiddlewarePatch } from './interfaces/index.js';
import { ConduitRoute } from './classes/index.js';
import ObjectHash from 'object-hash';
import { HermesErrorCodes } from './utils/errors.js';

export type LocalMiddlewareHandler = (
  params: ConduitRouteParameters,
) => Promise<Record<string, unknown> | void>;

export abstract class ConduitRouter {
  protected _expressRouter?: Router;
  protected _middlewares?: { [field: string]: ConduitMiddleware };
  protected _registeredRoutes: Map<string, ConduitRoute>;
  private _middlewareOwners: Map<string, string>;
  private _localMiddlewares: Map<string, LocalMiddlewareHandler> = new Map();
  private _refreshTimeout: NodeJS.Timeout | null = null;
  private _rateLimitRedis?: Redis | Cluster;

  protected constructor(private readonly grpcSdk: ConduitGrpcSdk) {
    this._registeredRoutes = new Map();
    this._middlewareOwners = new Map();
  }

  createRouter() {
    this._expressRouter = Router({ caseSensitive: true });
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
    this._localMiddlewares.clear();
    const client = this._rateLimitRedis;
    this._rateLimitRedis = undefined;
    client?.disconnect();
  }

  protected abstract _refreshRouter(): void;

  refreshRouter() {
    this.scheduleRouterRefresh();
  }

  extractResult(returnTypeFields: string, result: any) {
    switch (returnTypeFields) {
      case TYPE.JSON:
        return JSON.parse(result);
      default:
        return result;
    }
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
    // best effort: a cache that cannot be written must not become an unhandled rejection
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

  /**
   * Registers an in-process middleware. It takes precedence over a gRPC-registered
   * middleware of the same name. Synchronous throws are treated like rejections
   * (swallowed for the optional `name?` form). A returned object is shallow-cloned
   * before being merged into `params.context`, so a handler may safely return a cached
   * object. A local-only name has no owner and cannot be injected into a route via
   * `filterMiddlewaresPatch` (it throws NOT_FOUND, as that only knows gRPC-registered
   * middlewares); local middlewares must be named in the route's own middleware list.
   */
  registerLocalMiddleware(name: string, handler: LocalMiddlewareHandler) {
    this._localMiddlewares.set(name, handler);
  }

  unregisterLocalMiddleware(name: string) {
    this._localMiddlewares.delete(name);
  }

  async checkMiddlewares(params: ConduitRouteParameters, middlewares?: string[]) {
    let primaryPromise = Promise.resolve();
    middlewares?.forEach(m => {
      const middleware = m.split('?')[0];
      const local = this._localMiddlewares.get(middleware);
      if (local) {
        primaryPromise = primaryPromise.then(() =>
          Promise.resolve()
            .then(() => local(params))
            .then(result => {
              if (result && typeof result === 'object') {
                Object.assign(params.context as Record<string, unknown>, { ...result });
              }
            })
            .catch((err: Error) => {
              if (!m.includes('?')) throw err;
            }),
        );
      } else if (!this._middlewares?.hasOwnProperty(middleware)) {
        primaryPromise = Promise.reject(
          new ConduitError(
            'INTERNAL_SERVER_ERROR',
            500,
            'Middleware does not exist',
            HermesErrorCodes.INTERNAL_ERROR,
          ),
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

  private async checkRouteRateLimit(
    route: ConduitRouteOptions,
    ip: string,
  ): Promise<void> {
    if (!route.rateLimit) return;
    const { maxRequests, resetInterval } = route.rateLimit;
    const key = `limiter:route:${route.action}:${route.path}:${ip}`;
    // getClient() opens a new connection per call
    const redis = (this._rateLimitRedis ??= this.grpcSdk.redisManager.getClient());
    let requests: number;
    try {
      const count = await redis.incr(key);
      requests = count;
      if (count === 1) {
        await redis.expire(key, resetInterval);
      }
    } catch (err) {
      ConduitGrpcSdk.Logger.error(
        new Error(
          `Per-route rate limit: Redis unavailable, rejecting request: ${(err as Error).message}`,
        ),
      );
      throw new ConduitError(
        'RATE_LIMIT',
        429,
        'Rate limit check unavailable',
        HermesErrorCodes.RATE_LIMIT_UNAVAILABLE,
      );
    }
    if (requests > maxRequests) {
      throw new ConduitError(
        'RATE_LIMIT',
        429,
        'Too Many Requests',
        HermesErrorCodes.RATE_LIMIT_EXCEEDED,
      );
    }
  }

  /**
   * Runs per-route rate limiting (when configured) then named route middlewares.
   * Middlewares mutate `params.context` in place, same as `checkMiddlewares`.
   */
  async preHandle(
    route: ConduitRouteOptions,
    params: ConduitRouteParameters,
    ip?: string,
  ): Promise<void> {
    if (ip) {
      params.clientIp = ip;
      await this.checkRouteRateLimit(route, ip);
    }
    await this.checkMiddlewares(params, route.middlewares);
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

  /** Whether a middleware registered through gRPC by that name is currently known. */
  hasMiddleware(name: string): boolean {
    return (
      !!this._middlewares && Object.prototype.hasOwnProperty.call(this._middlewares, name)
    );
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

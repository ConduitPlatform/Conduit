import {
  Handler,
  IRouterMatcher,
  NextFunction,
  Request,
  Response,
  Router,
} from 'express';
import { SwaggerGenerator } from './Swagger.js';
import { extractRequestData, validateParams } from './util.js';
import { toErrorResponse } from '../utils/errors.js';
import { extractClientIp } from '../utils/extractClientIp.js';
import {
  applyResponseMeta,
  extractResponseMeta,
  stripResponseMeta,
} from '../utils/responseMeta.js';
import { createHashKey, extractCaching } from '../cache.utils.js';
import { ConduitRouter } from '../Router.js';
import {
  ConduitError,
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteParameters,
  TYPE,
} from '@conduitplatform/grpc-sdk';
import { ConduitRequest, Cookie } from '../interfaces/index.js';
import { SwaggerRouterMetadata } from '../types/index.js';
import { ConduitRoute, TypeRegistry } from '../classes/index.js';
import { apiReference } from '@scalar/express-api-reference';

import swaggerUi from 'swagger-ui-express';

export class RestController extends ConduitRouter {
  private _privateHeaders: string[];
  private _registeredLocalRoutes: Map<string, Handler | Handler[]>;
  private _swagger?: SwaggerGenerator;

  constructor(
    grpcSdk: ConduitGrpcSdk,
    getSwaggerRouterMetadata: () => SwaggerRouterMetadata = () => ({
      servers: [],
      urlPrefix: '',
      securitySchemes: {},
      globalSecurityHeaders: [],
      setExtraRouteHeaders: () => {},
    }),
    private readonly metrics?: {
      registeredRoutes?: {
        name: string;
      };
    },
  ) {
    super(grpcSdk);
    this._registeredLocalRoutes = new Map();
    this._swagger = new SwaggerGenerator(getSwaggerRouterMetadata);
    this.initializeRouter();
    TypeRegistry.getInstance(grpcSdk, {
      name: 'rest',
      updateHandler: this._swagger.updateSchemaType.bind(this._swagger),
    });
  }

  registerRoute(
    path: string,
    router:
      | Router
      | ((req: Request, res: Response, next: NextFunction) => void)
      | ((req: Request, res: Response, next: NextFunction) => void)[],
  ) {
    const key = `*-${path}`;
    const registered = this._registeredLocalRoutes.has(key);
    this._registeredLocalRoutes.set(key, router);
    if (registered) {
      this.refreshRouter();
    } else {
      this.addRoute(path, router);
      if (this.metrics?.registeredRoutes) {
        ConduitGrpcSdk.Metrics?.increment(this.metrics.registeredRoutes.name, 1, {
          transport: 'rest',
        });
      }
    }
  }

  registerConduitRoute(route: ConduitRoute) {
    if (!this.routeChanged(route)) return;
    const key = `${route.input.action}-${route.input.path}`;
    const registered = this._registeredRoutes.has(key);
    this._registeredRoutes.set(key, route);
    if (!registered) {
      this.addConduitRoute(route);
      if (this.metrics?.registeredRoutes) {
        ConduitGrpcSdk.Metrics?.increment(this.metrics.registeredRoutes.name, 1, {
          transport: 'rest',
        });
      }
    }
  }

  private addRoute(
    path: string,
    router:
      | Router
      | ((req: Request, res: Response, next: NextFunction) => void)
      | ((req: Request, res: Response, next: NextFunction) => void)[],
  ) {
    this._expressRouter!.use(path, router);
  }

  private addConduitRoute(route: ConduitRoute) {
    let routerMethod: IRouterMatcher<Router>;
    switch (route.input.action) {
      case ConduitRouteActions.GET: {
        routerMethod = this._expressRouter!.get.bind(this._expressRouter);
        break;
      }
      case ConduitRouteActions.POST: {
        routerMethod = this._expressRouter!.post.bind(this._expressRouter);
        break;
      }
      case ConduitRouteActions.DELETE: {
        routerMethod = this._expressRouter!.delete.bind(this._expressRouter);
        break;
      }
      case ConduitRouteActions.UPDATE: {
        routerMethod = this._expressRouter!.put.bind(this._expressRouter);
        break;
      }
      case ConduitRouteActions.PATCH: {
        routerMethod = this._expressRouter!.patch.bind(this._expressRouter);
        break;
      }
      default: {
        routerMethod = this._expressRouter!.get.bind(this._expressRouter);
      }
    }
    routerMethod(route.input.path, this.constructHandler(route));
    this._swagger!.addRouteSwaggerDocumentation(route);
  }

  constructHandler(route: ConduitRoute): (req: Request, res: Response) => void {
    const self = this;
    return (req, res) => {
      const context = { ...extractRequestData(req), params: {} };
      if (!route.input.captureRawBody) {
        delete context.rawBody;
        delete (req as ConduitRequest).rawBody;
      }
      if (!route.input.captureRawHeaders) {
        delete (context as ConduitRouteParameters).rawHeaders;
      }
      let hashKey: string;
      const { caching, cacheAge, scope } = extractCaching(
        route,
        req.headers['cache-control'],
      );
      // Validation runs synchronously: without this the error would escape to Express'
      // default handler instead of the JSON error response.
      try {
        const unknownKeys: 'strict' | 'strip' | 'passthrough' =
          route.input.strictParams === true
            ? 'strict'
            : route.input.strictParams === false
              ? 'passthrough'
              : 'strip';
        if (route.input.bodyParams)
          context.bodyParams = validateParams(
            context.bodyParams,
            route.input.bodyParams,
            {
              unknownKeys,
              coerce: false,
            },
          );
        if (route.input.queryParams)
          context.queryParams = validateParams(
            context.queryParams,
            route.input.queryParams,
            { unknownKeys, coerce: true },
          );
        if (route.input.urlParams)
          context.urlParams = validateParams(context.urlParams, route.input.urlParams, {
            unknownKeys,
            coerce: true,
          });
      } catch (err) {
        return self.handleError(res)(err as Error);
      }
      // a body the route does not declare is never validated, so it does not contribute
      // params (handlers can still read it from bodyParams)
      const ignoreBody = !route.input.bodyParams;
      context.params = {
        ...(ignoreBody ? {} : context.bodyParams),
        ...context.queryParams,
        ...context.urlParams,
      };
      const ip = extractClientIp(req.headers, req.socket?.remoteAddress);
      self
        .preHandle(route.input, context, ip)
        .then(() => {
          if (route.input.action !== ConduitRouteActions.GET) {
            return route.executeRequest(context);
          }
          if (caching) {
            hashKey = createHashKey(context.path, context.context, context.params);
            return this.findInCache(hashKey)
              .then(r => {
                if (r) {
                  return { fromCache: true, data: JSON.parse(r) };
                } else {
                  return route.executeRequest(context);
                }
              })
              .catch(() => {
                return route.executeRequest(context);
              });
          } else {
            return route.executeRequest(context);
          }
        })
        .then(r => {
          const meta = r.fromCache ? { headers: {} } : extractResponseMeta(r);
          if (r.setCookies && r.setCookies.length) {
            r.setCookies.forEach((cookie: Cookie) => {
              if (cookie.options.path === '') delete cookie.options.path;
              if (!cookie.options.domain || cookie.options.domain === '') {
                delete cookie.options.domain;
              }
              res.cookie(cookie.name, cookie.value, cookie.options);
            });
          }
          if (r.removeCookies && r.removeCookies.length) {
            r.removeCookies.forEach((cookie: Cookie) => {
              if (cookie.options.path === '') delete cookie.options.path;
              if (!cookie.options.domain || cookie.options.domain === '') {
                delete cookie.options.domain;
              }
              res.clearCookie(cookie.name, cookie.options);
            });
          }
          if (r.redirect) {
            res.removeHeader('Authorization');
            this._privateHeaders.forEach(h => res.removeHeader(h));
            applyResponseMeta(res, { headers: meta.headers });
            const redirectStatus =
              meta.statusCode !== undefined &&
              meta.statusCode >= 300 &&
              meta.statusCode < 400
                ? meta.statusCode
                : 302;
            return res.redirect(redirectStatus, r.redirect);
          } else {
            let result;
            if (r.fromCache) {
              return res.status(200).json(r.data);
            } else {
              result = r.result ?? r;
            }
            try {
              // Handle gRPC route responses
              result = JSON.parse(result);
            } catch {
              if (typeof result === 'string') {
                // Nest plain string responses
                result = {
                  result: this.extractResult(route.returnTypeFields as string, result),
                };
              }
            }
            delete result.setCookies;
            delete result.removeCookies;
            if (result === r) stripResponseMeta(result, meta);
            // cached hits replay neither the status nor the headers
            const cacheable =
              (meta.statusCode === undefined || meta.statusCode < 300) &&
              Object.keys(meta.headers).length === 0;
            if (route.input.action === ConduitRouteActions.GET && caching && cacheable) {
              this.storeInCache(hashKey, result, cacheAge!);
              res.setHeader('Cache-Control', `${scope}, max-age=${cacheAge}`);
            } else {
              res.setHeader('Cache-Control', 'no-store');
            }
            applyResponseMeta(res, meta);
            res.json(result);
            res.end();
          }
        })
        .catch(this.handleError(res));
    };
  }

  handleError(res: Response): (err: Error | ConduitError) => void {
    return (err: Error | ConduitError | any) => {
      const response = toErrorResponse(err);
      // Typed errors of a module are already logged there, with their cause. Those
      // raised in-process (core and router routes) only reach the log here.
      const debug = (err as { debugLogInfo?: unknown } | null)?.debugLogInfo;
      if (response.conduitCode && (response.status < 500 || debug)) {
        ConduitGrpcSdk.Logger.error(
          `[${response.conduitCode}] ${response.message}${debug ? `: ${debug}` : ''}`,
        );
      } else {
        ConduitGrpcSdk.Logger.error(err);
      }
      res.status(response.status).json(response);
    };
  }

  protected _refreshRouter() {
    this.initializeRouter();
    this._swagger?.cleanup();
    this._registeredLocalRoutes.forEach((route, key) => {
      const [_, path] = key.split('-');
      this.addRoute(path, route);
    });
    this._registeredRoutes.forEach(route => {
      this.addConduitRoute(route);
    });
    this._swagger?.importDbTypes();
  }

  private initializeRouter() {
    const swaggerRouterMetadata = this._swagger?.getSwaggerRouterMetadata();
    if (swaggerRouterMetadata) {
      this._privateHeaders =
        swaggerRouterMetadata.globalSecurityHeaders.length > 0
          ? Object.keys(swaggerRouterMetadata.globalSecurityHeaders[0] ?? {})
          : [];
    }
    this.createRouter();
    const self = this;
    this._expressRouter!.use('/swagger', swaggerUi.serve);
    this._expressRouter!.get('/swagger', (req, res, next) =>
      swaggerUi.setup(self._swagger!.swaggerDoc)(req, res, next),
    );

    this._expressRouter!.use(
      '/reference',
      apiReference({
        sources: [
          {
            url: '/swagger.json',
            default: true,
          },
        ],
      }),
    );
    this._expressRouter!.get('/swagger.json', (req, res) => {
      res.send(JSON.stringify(this._swagger!.swaggerDoc));
    });
    this._expressRouter!.use((req: Request, res: Response, next: NextFunction) => {
      next();
    });
  }

  /**
   * Get the Swagger/OpenAPI document
   * Used by MCP resources to expose API documentation
   */
  getSwaggerDoc(): Record<string, unknown> | null {
    return this._swagger?.swaggerDoc ?? null;
  }

  shutDown() {
    TypeRegistry.removeTransport('rest');
    super.shutDown();
    this._registeredLocalRoutes.clear();
    delete this._swagger;
  }
}

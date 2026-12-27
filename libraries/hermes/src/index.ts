import express, { Express, NextFunction, Request, Response, Router } from 'express';
import { RestController } from './Rest/index.js';
import { GraphQLController } from './GraphQl/GraphQL.js';
import { SocketController } from './Socket/Socket.js';
import {
  DEFAULT_SOCKET_SETTINGS,
  normalizeSocketSettings,
  SocketSettings,
} from './Socket/socketLimits.js';
import type { SocketRecoveryCheck } from './Socket/recoveryCheck.js';
import type { LocalMiddlewareHandler } from './Router.js';
import {
  MCP_CONSTANTS,
  MCPConfig,
  MCPController,
  SwaggerDocProvider,
  API_GUIDE_CONTENT,
} from './MCP/index.js';
import {
  ConduitError,
  ConduitGrpcSdk,
  GrpcError,
  IConduitLogger,
  UntypedArray,
} from '@conduitplatform/grpc-sdk';
import { status } from '@grpc/grpc-js';
import http from 'http';
import {
  ConduitMiddleware,
  ConduitRequest,
  ConduitSocket,
  MiddlewarePatch,
  SocketPush,
} from './interfaces/index.js';
import { SwaggerRouterMetadata } from './types/index.js';
import cookieParser from 'cookie-parser';
import ObjectHash from 'object-hash';
import path from 'path';
import { ConduitRoute } from './classes/index.js';
import { createRouteMiddleware } from './utils/logger.js';
import { captureRequestRawBody } from './Rest/util.js';
import { toErrorResponse } from './utils/errors.js';
import { fileURLToPath } from 'node:url';
import { instrumentationMiddleware } from './metrics/middleware.js';
import { RouteTrie } from './metrics/RouteTrie.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export class ConduitRoutingController {
  private _restRouter?: RestController;
  private _graphQLRouter?: GraphQLController;
  private _socketRouter?: SocketController;
  private _mcpRouter?: MCPController;

  private _middlewareRouter: Router;
  private readonly _cleanupTimeoutMs: number;
  private _cleanupTimeout: NodeJS.Timeout | null = null;
  /** Replayed on every HTTP transport that is enabled later. */
  private readonly _conduitRoutesByKey: Map<string, ConduitRoute> = new Map();
  /** Sockets registered before Socket.IO starts; replayed in initSockets. */
  private readonly _conduitSocketsByPath: Map<string, ConduitSocket> = new Map();
  private readonly _socketMiddlewares: Array<
    (req: ConduitRequest, res: Response, next: NextFunction) => void
  > = [];
  private _socketRecoveryCheck?: SocketRecoveryCheck;
  private _socketSettings: SocketSettings = DEFAULT_SOCKET_SETTINGS;
  private readonly _localMiddlewares: Map<string, LocalMiddlewareHandler> = new Map();
  /** Replayed on every transport that is enabled later. */
  private readonly _routeMiddlewares: Array<{
    middleware: ConduitMiddleware;
    moduleUrl: string;
  }> = [];
  private readonly routeTrie: RouteTrie = new RouteTrie();
  readonly expressApp: Express = express();
  readonly server = http.createServer(this.expressApp);

  constructor(
    private readonly httpPort: number,
    private readonly socketPort: number,
    private readonly baseUrl: string,
    private readonly grpcSdk: ConduitGrpcSdk,
    cleanupTimeoutMs: number = 0,
    private readonly getSwaggerMetadata?: () => SwaggerRouterMetadata,
    private readonly metrics?: {
      registeredRoutes?: {
        name: string;
      };
    },
  ) {
    this._cleanupTimeoutMs = cleanupTimeoutMs < 0 ? 0 : Math.round(cleanupTimeoutMs);
    this.start();
    this._middlewareRouter = Router({ caseSensitive: true });
    this._middlewareRouter.use(
      baseUrl,
      (req: Request, res: Response, next: NextFunction) => {
        next();
      },
    );

    const self = this;
    const histogram = ConduitGrpcSdk.Metrics?.createHistogram({
      name: 'http_request_duration_seconds',
      help: 'Duration of HTTP requests in seconds',
      labelNames: ['method', 'route', 'code'],
      buckets: [0.1, 0.3, 0.5, 0.7, 1, 3, 5, 7, 10],
    });
    this.expressApp.use(baseUrl, instrumentationMiddleware(this.routeTrie, histogram));
    this.expressApp.use(baseUrl, (req, res, next) => {
      self._middlewareRouter(req, res, next);
    });

    this.expressApp.use(
      baseUrl,
      (err: ConduitError, req: Request, res: Response, _: NextFunction) => {
        // Errors of global middlewares (body parsers, security checks) share the shape of
        // every other error response.
        const response = toErrorResponse(err);
        res.status(response.status).json(response);
      },
    );

    this.expressApp.use(baseUrl, (req, res, next) => {
      if (req.url.startsWith('/graphql')) {
        if (!this._graphQLRouter) {
          return res
            .status(500)
            .json({ message: 'GraphQL is not enabled on this server!' });
        }
        this._graphQLRouter?.handleRequest(req, res, next);
      } else if (req.url.startsWith('/mcp')) {
        if (!this._mcpRouter) {
          return res.status(500).json({ message: 'MCP is not enabled on this server!' });
        }
        this._mcpRouter?.handleRequest(req, res, next);
      } else {
        // this needs to be a function to hook on whatever the current router is
        self._restRouter?.handleRequest(req, res, next);
      }
    });
    this.registerGlobalMiddleware();
  }

  start() {
    this.server
      .addListener('error', this.onError.bind(this))
      .addListener('listening', this.onListening.bind(this));
    this.server.listen(this.httpPort);
  }

  initRest() {
    if (this._restRouter) return;
    this._restRouter = new RestController(
      this.grpcSdk,
      this.getSwaggerMetadata,
      this.metrics,
    );
    this.replayLocalMiddlewares(this._restRouter);
    this.replayRoutes(this._restRouter);
  }

  initGraphQL() {
    if (this._graphQLRouter) return;
    this._graphQLRouter = new GraphQLController(this.grpcSdk, this.metrics);
    this.replayLocalMiddlewares(this._graphQLRouter);
    this.replayRoutes(this._graphQLRouter);
  }

  initSockets() {
    if (this._socketRouter) return;
    this._socketRouter = new SocketController(
      this.socketPort,
      this.grpcSdk,
      this.expressApp,
      this.metrics,
      this._socketSettings,
    );
    this.replayLocalMiddlewares(this._socketRouter);
    this._socketRouter.setSocketRecoveryCheck(this._socketRecoveryCheck);
    for (const middleware of this._socketMiddlewares) {
      this._socketRouter.registerGlobalMiddleware(middleware);
    }
    for (const { middleware } of this._routeMiddlewares) {
      this._socketRouter.registerMiddleware(middleware);
    }
    for (const socket of this._conduitSocketsByPath.values()) {
      this._socketRouter.registerConduitSocket(socket);
    }
  }

  initMCP(config?: {
    enabled?: boolean;
    transport?: { options?: { pingInterval?: number; sessionTimeout?: number } };
    /** Optional provider for Client/Router API swagger documentation */
    clientSwaggerProvider?: SwaggerDocProvider;
    /** Optional API guide content (markdown) */
    apiGuideContent?: string;
  }) {
    if (this._mcpRouter) return;

    // Build full config with defaults and constants
    const fullConfig: MCPConfig = {
      enabled: config?.enabled ?? true,
      path: MCP_CONSTANTS.PATH,
      protocolVersion: MCP_CONSTANTS.PROTOCOL_VERSION,
      serverInfo: MCP_CONSTANTS.SERVER_INFO,
      capabilities: MCP_CONSTANTS.CAPABILITIES,
    };

    this._mcpRouter = new MCPController(this.grpcSdk, fullConfig, this.metrics);
    this.replayLocalMiddlewares(this._mcpRouter);

    // Set up Admin API swagger provider (from this server's REST router)
    // This provides the swagger doc for the Admin API that MCP tools correspond to
    this._mcpRouter.setAdminSwaggerProvider(() => {
      return this._restRouter?.getSwaggerDoc() ?? null;
    });

    // Set up Client API swagger provider if provided
    if (config?.clientSwaggerProvider) {
      this._mcpRouter.setClientSwaggerProvider(config.clientSwaggerProvider);
    }

    // Set up API guide content (use provided content or default)
    this._mcpRouter.setApiGuideContent(config?.apiGuideContent ?? API_GUIDE_CONTENT);

    this.replayRoutes(this._mcpRouter);
  }

  stopRest() {
    if (!this._restRouter) return;
    this._restRouter.shutDown();
    delete this._restRouter;
  }

  stopGraphQL() {
    if (!this._graphQLRouter) return;
    this._graphQLRouter.shutDown();
    delete this._graphQLRouter;
  }

  stopSockets() {
    if (!this._socketRouter) return;
    this._socketRouter.shutDown();
    delete this._socketRouter;
  }

  stopMCP() {
    if (!this._mcpRouter) return;
    this._mcpRouter.shutDown();
    delete this._mcpRouter;
  }

  /**
   * Set the API guide content for MCP resources
   * This provides a markdown guide explaining Admin vs Client APIs
   */
  setMCPApiGuideContent(content: string): void {
    this._mcpRouter?.setApiGuideContent(content);
  }

  /**
   * Set the Client/Router API swagger provider for MCP resources
   * This enables agents to access Client API documentation
   */
  setMCPClientSwaggerProvider(provider: SwaggerDocProvider): void {
    this._mcpRouter?.setClientSwaggerProvider(provider);
  }

  registerMiddleware(
    middleware: (req: ConduitRequest, res: Response, next: NextFunction) => void,
    socketMiddleware: boolean,
  ) {
    this._middlewareRouter.use(middleware);
    if (socketMiddleware) {
      this._socketMiddlewares.push(middleware);
      this._socketRouter?.registerGlobalMiddleware(middleware);
    }
  }

  registerRouteMiddleware(middleware: ConduitMiddleware, moduleUrl: string) {
    this._restRouter?.registerMiddleware(middleware);
    this._graphQLRouter?.registerMiddleware(middleware);
    // Last-write-wins by name (matches ConduitRouter.registerMiddleware), so repeated
    // registrations of the same middleware don't grow the list or duplicate on replay.
    const existing = this._routeMiddlewares.findIndex(
      entry => entry.middleware.name === middleware.name,
    );
    if (existing === -1) {
      this._routeMiddlewares.push({ middleware, moduleUrl });
    } else {
      this._routeMiddlewares[existing] = { middleware, moduleUrl };
    }
    this._socketRouter?.registerMiddleware(middleware);
    this._mcpRouter?.registerMiddleware(middleware);
  }

  /** Registers an in-process middleware on every transport; overrides gRPC middlewares of the same name. */
  registerLocalMiddleware(name: string, handler: LocalMiddlewareHandler) {
    this._localMiddlewares.set(name, handler);
    this._restRouter?.registerLocalMiddleware(name, handler);
    this._graphQLRouter?.registerLocalMiddleware(name, handler);
    this._socketRouter?.registerLocalMiddleware(name, handler);
    this._mcpRouter?.registerLocalMiddleware(name, handler);
  }

  unregisterLocalMiddleware(name: string) {
    this._localMiddlewares.delete(name);
    this._restRouter?.unregisterLocalMiddleware(name);
    this._graphQLRouter?.unregisterLocalMiddleware(name);
    this._socketRouter?.unregisterLocalMiddleware(name);
    this._mcpRouter?.unregisterLocalMiddleware(name);
  }

  /**
   * Socket limits (message size, event rate limit, token-expiry disconnect). Stored
   * for the next initSockets and applied to the running socket server, if any.
   */
  setSocketSettings(settings: Partial<SocketSettings>) {
    this._socketSettings = normalizeSocketSettings(settings);
    this._socketRouter?.applySettings(this._socketSettings);
  }

  /** Re-authentication hook for sockets recovered via Socket.IO connection state recovery. */
  setSocketRecoveryCheck(check?: SocketRecoveryCheck) {
    this._socketRecoveryCheck = check;
    this._socketRouter?.setSocketRecoveryCheck(check);
  }

  private replayLocalMiddlewares(router: {
    registerLocalMiddleware(name: string, handler: LocalMiddlewareHandler): void;
  }) {
    for (const [name, handler] of this._localMiddlewares) {
      router.registerLocalMiddleware(name, handler);
    }
  }

  private replayRoutes(router: RestController | GraphQLController | MCPController) {
    for (const { middleware } of this._routeMiddlewares) {
      router.registerMiddleware(middleware);
    }
    if (this._conduitRoutesByKey.size === 0) return;
    for (const route of this._conduitRoutesByKey.values()) {
      router.registerConduitRoute(route);
    }
    router.scheduleRouterRefresh();
  }

  patchRouteMiddlewares(patch: MiddlewarePatch) {
    // Also without a running transport: one that is enabled later serves this route.
    const route = this._conduitRoutesByKey.get(`${patch.action}-${patch.path}`);
    if (route) route.input.middlewares = patch.middlewares;
    this._restRouter?.patchRouteMiddlewares(patch);
    this._graphQLRouter?.patchRouteMiddlewares(patch);
  }

  /** Whether a middleware registered through gRPC by that name is currently known. */
  hasMiddleware(name: string): boolean {
    return this._routeMiddlewares.some(entry => entry.middleware.name === name);
  }

  filterMiddlewaresPatch(
    routeMiddlewares: string[],
    patchMiddlewares: string[],
    moduleUrl: string,
  ) {
    const injected = patchMiddlewares.filter(m => !routeMiddlewares.includes(m));
    const removed = routeMiddlewares.filter(m => !patchMiddlewares.includes(m));
    injected.forEach(m => {
      if (!this.hasMiddleware(m)) {
        throw new GrpcError(status.NOT_FOUND, 'Middleware not registered');
      }
    });
    removed.forEach(m => {
      const owner = this._routeMiddlewares.find(e => e.middleware.name === m)?.moduleUrl;
      if (owner !== moduleUrl) {
        throw new GrpcError(status.PERMISSION_DENIED, `Removal of ${m} not allowed`);
      }
    });
    return [injected, removed];
  }

  registerRoute(
    path: string,
    router:
      | Router
      | ((req: Request, res: Response, next: NextFunction) => void)
      | ((req: Request, res: Response, next: NextFunction) => void)[],
  ) {
    this._restRouter?.registerRoute(path, router);
  }

  registerConduitRoute(route: ConduitRoute) {
    const key = `${route.input.action}-${route.input.path}`;
    // An identical route may come from another address of its module, which the hashes do
    // not show: the route in use (one object for all transports) takes over its handler.
    const known = this._conduitRoutesByKey.get(key);
    if (known && ObjectHash.sha1(known) === ObjectHash.sha1(route)) {
      known.useHandlerOf(route);
      route = known;
    }
    this._conduitRoutesByKey.set(key, route);
    this.routeTrie.insert(route.input.action, route.input.path);
    this._graphQLRouter?.registerConduitRoute(route);
    this._restRouter?.registerConduitRoute(route);
    this._mcpRouter?.registerConduitRoute(route);
  }

  registerConduitSocket(socket: ConduitSocket) {
    // Same as for routes; connected clients stay connected.
    const known = this._conduitSocketsByPath.get(socket.input.path);
    if (known && ObjectHash.sha1(known) === ObjectHash.sha1(socket)) {
      known.useHandlersOf(socket);
      socket = known;
    }
    this._conduitSocketsByPath.set(socket.input.path, socket);
    this._socketRouter?.registerConduitSocket(socket);
  }

  cleanupRoutes(routes: UntypedArray) {
    if (this._cleanupTimeoutMs === 0) {
      this._cleanupRoutes(routes);
    } else {
      if (this._cleanupTimeout) {
        clearTimeout(this._cleanupTimeout);
        this._cleanupTimeout = null;
      }
      this._cleanupTimeout = setTimeout(() => {
        try {
          this._cleanupRoutes(routes);
        } catch (err) {
          ConduitGrpcSdk.Logger.error(err as Error);
        }
        this._cleanupTimeout = null;
      }, this._cleanupTimeoutMs);
    }
  }

  private _cleanupRoutes(routes: UntypedArray) {
    const typed = routes as { action: string; path: string }[];
    const keepKeys = new Set(typed.map(r => `${r.action}-${r.path}`));
    for (const key of [...this._conduitRoutesByKey.keys()]) {
      if (!keepKeys.has(key)) {
        this._conduitRoutesByKey.delete(key);
      }
    }
    this._restRouter?.cleanupRoutes(typed);
    this._graphQLRouter?.cleanupRoutes(typed);
    this._mcpRouter?.cleanupRoutes(typed);
  }

  async socketPush(data: SocketPush) {
    return (await this._socketRouter?.handleSocketPush(data)) ?? false;
  }

  getLocalRoomUserIds(namespace: string, room: string): Promise<string[]> {
    return (
      this._socketRouter?.getLocalRoomUserIds(namespace, room) ?? Promise.resolve([])
    );
  }

  getLocalRoomsWithPrefix(namespace: string, prefix: string): Promise<string[]> {
    return (
      this._socketRouter?.getLocalRoomsWithPrefix(namespace, prefix) ??
      Promise.resolve([])
    );
  }

  /** True if any enabled transport would change this route (new or definition changed). */
  private anyTransportRouteChanged(route: ConduitRoute): boolean {
    const rest = this._restRouter?.routeChanged(route);
    const gql = this._graphQLRouter?.routeChanged(route);
    const mcp = this._mcpRouter?.routeChanged(route);
    if (rest === true || gql === true || mcp === true) return true;
    if (rest === undefined && gql === undefined && mcp === undefined) return true;
    return false;
  }

  registerRoutes(
    processedRoutes: (ConduitRoute | ConduitMiddleware | ConduitSocket)[],
    url?: string,
  ) {
    let needsRouterRefresh = false;
    processedRoutes.forEach(r => {
      if (r instanceof ConduitMiddleware) {
        needsRouterRefresh = true;
        ConduitGrpcSdk.Logger.log(
          'New middleware registered: ' + r.input.path + ' handler url: ' + url,
        );
        this.registerRouteMiddleware(r, url!);
      } else if (r instanceof ConduitSocket) {
        needsRouterRefresh = true;
        ConduitGrpcSdk.Logger.log(
          'New socket registered: ' + r.input.path + ' handler url: ' + url,
        );
        this.registerConduitSocket(r);
      } else {
        if (this.anyTransportRouteChanged(r)) {
          needsRouterRefresh = true;
        }
        ConduitGrpcSdk.Logger.log(
          'New route registered: ' +
            r.input.action +
            ' ' +
            r.input.path +
            ' handler url: ' +
            url,
        );
        this.registerConduitRoute(r);
      }
    });
    if (needsRouterRefresh) {
      this._restRouter?.scheduleRouterRefresh();
      this._graphQLRouter?.scheduleRouterRefresh();
      this._mcpRouter?.scheduleRouterRefresh();
    }
  }

  onError(error: any) {
    if (error.syscall !== 'listen') {
      throw error;
    }
    const bind =
      typeof this.httpPort === 'string'
        ? 'Pipe ' + this.httpPort
        : 'Port ' + this.httpPort;
    // handle specific listen errors with friendly messages
    switch (error.code) {
      case 'EACCES':
        ConduitGrpcSdk.Logger.error(bind + ' requires elevated privileges');
        process.exit(1);
        break;
      case 'EADDRINUSE':
        ConduitGrpcSdk.Logger.error(bind + ' is already in use');
        process.exit(1);
        break;
      default:
        throw error;
    }
  }

  onListening() {
    const address = this.server.address();
    const bind =
      typeof address === 'string' ? 'pipe ' + address : 'port ' + address?.port;
    ConduitGrpcSdk.Logger.log('HTTP server listening on ' + bind);
  }

  private registerGlobalMiddleware() {
    this.registerMiddleware(
      createRouteMiddleware((ConduitGrpcSdk.Logger as IConduitLogger).winston),
      false,
    );
    // verify retains buffer until route gate clears req.rawBody
    this.registerMiddleware(
      express.raw({
        limit: '50mb',
        type: req => {
          const ct = req.headers['content-type'] || '';
          return (
            !ct.startsWith('application/json') &&
            !ct.startsWith('application/x-www-form-urlencoded')
          );
        },
        verify: captureRequestRawBody,
      }),
      false,
    );
    this.registerMiddleware(
      express.json({ limit: '50mb', verify: captureRequestRawBody }),
      false,
    );
    this.registerMiddleware(
      express.urlencoded({
        limit: '50mb',
        extended: false,
        verify: captureRequestRawBody,
      }),
      false,
    );
    this.registerMiddleware(cookieParser(), false);
    this.registerMiddleware(express.static(path.join(__dirname, 'public')), false);

    // this.registerMiddleware(
    //   (error: any, req: Request, res: Response, _: NextFunction) => {
    //     let status = error.status;
    //     if (status === null || status === undefined) status = 500;
    //     res.status(status).json({ error: error.message });
    //   },
    //   false
    // );
  }
}

export { isSocketHandshake, markSocketHandshake } from './Socket/isSocketHandshake.js';
export { resolveEngineNamespacePath } from './Socket/resolveEngineNamespacePath.js';
export type { LocalMiddlewareHandler } from './Router.js';
export { guardRecoveredSocket } from './Socket/recoveryCheck.js';
export type { SocketRecoveryCheck } from './Socket/recoveryCheck.js';
export {
  DEFAULT_SOCKET_SETTINGS,
  normalizeSocketSettings,
} from './Socket/socketLimits.js';
export type { SocketEventRateLimit, SocketSettings } from './Socket/socketLimits.js';
export * from './interfaces/index.js';
export * from './types/index.js';
export * from './classes/index.js';
export * from './utils/GrpcConverter.js';
export * from './utils/extractClientIp.js';
export * from './utils/errors.js';
export { incrementRateLimit } from './utils/rateLimit.js';
export { mapGrpcErrorToHttp } from './Rest/util.js';
export * from './MCP/index.js';

import path from 'path';
import {
  Client,
  credentials,
  loadPackageDefinition,
  Metadata,
  ServiceClientConstructor,
} from '@grpc/grpc-js';
import {
  ConduitRouteOptions,
  ConduitRouteParameters,
  ConduitRouteReturnDefinition,
  Indexable,
  refreshGrpcToken,
} from '@conduitplatform/grpc-sdk';
import {
  ConduitMiddleware,
  ConduitSocket,
  ConduitSocketEvent,
  ConduitSocketParameters,
  EventResponse,
  instanceOfSocketProtoDescription,
  JoinRoomResponse,
  RouteT,
  SocketProtoDescription,
} from '../interfaces/index.js';
import { ConduitRoute } from '../classes/index.js';

import protoLoader from '@grpc/proto-loader';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
function getDescriptor() {
  const protoPath = path.resolve(__dirname, '../module.proto');
  const packageDefinition = protoLoader.loadSync(protoPath, {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  return loadPackageDefinition(packageDefinition);
}

export function grpcToConduitRoute(
  routerName: string,
  request: {
    routes: RouteT[];
    routerUrl: string;
  },
  // Left out when the routes have their served paths already.
  moduleName?: string,
  grpcToken?: string,
): (ConduitRoute | ConduitMiddleware | ConduitSocket)[] {
  const routes = request.routes;
  setServedPaths(routes, moduleName);

  let routerDescriptor: any = getDescriptor();
  if (routerName === 'Router') {
    routerDescriptor = routerDescriptor.conduit.module.v1.ClientRouter;
  } else {
    routerDescriptor = routerDescriptor.conduit.module.v1.AdminRouter;
  }
  const serverIp = request.routerUrl;
  const client = new (routerDescriptor as ServiceClientConstructor)(
    serverIp,
    credentials.createInsecure(),
    {
      'grpc.max_receive_message_length': 1024 * 1024 * 100,
      'grpc.max_send_message_length': 1024 * 1024 * 100,
      // round-robin by default to support multiple resolved IPs
      'grpc.service_config': JSON.stringify({
        loadBalancingConfig: [{ round_robin: {} }],
      }),
      // re-resolve DNS entries every 5s so newly added Pods appear quickly (k8s)
      'grpc.dns_min_time_between_resolutions_ms': 5000,
      // keepalive pings to detect dead connections (10s idle)
      'grpc.keepalive_time_ms': 10000,
      // reach a restarted module soon (the default backoff grows to 2 minutes)
      'grpc.max_reconnect_backoff_ms': 5000,
    },
  );

  return createHandlers(routes, client, grpcToken);
}

function createHandlers(routes: RouteT[], client: Client, grpcToken?: string) {
  const finalRoutes: (ConduitRoute | ConduitMiddleware | ConduitSocket)[] = [];

  const createMetadata = () => {
    const metadata = new Metadata();
    const token = refreshGrpcToken(grpcToken);
    if (token) {
      metadata.add('grpc-token', token);
    }
    return metadata;
  };
  routes.forEach(r => {
    let route;
    if (instanceOfSocketProtoDescription(r)) {
      route = createHandlerForSocket(r, client, createMetadata);
    } else {
      route = createHandlerForRoute(r as RouteT, client, createMetadata);
    }

    if (route != undefined) {
      finalRoutes.push(route);
    }
  });

  return finalRoutes;
}

/** The path a route of a module is served at. */
function moduleRoutePath(path: string, moduleName?: string): string {
  if (!path.startsWith('/')) path = `/${path}`;
  // Skip module prefix for 'communications' to maintain backward compatibility
  if (!moduleName || moduleName === 'communications') return path;
  const hook = `/hook/${moduleName}`;
  if (path.startsWith(`/${moduleName}/`) || path.startsWith(`${hook}/`)) return path;
  if (path.startsWith('/hook')) return path.replace('/hook', hook);
  return `/${moduleName}${path}`;
}

function moduleSocketPath(path: string, moduleName?: string): string {
  if (!moduleName || moduleName === 'communications') return path;
  if (!path.startsWith('/')) path = `/${path}`;
  return path.startsWith(`/${moduleName}/`) ? path : `/${moduleName}${path}`;
}

/**
 * Changes the paths of definitions as modules send them, without their name, to those
 * served. Call it once: it cannot tell a served `/hook/<module>x` from one that was sent.
 */
export function setServedPaths(routes: RouteT[], moduleName?: string) {
  for (const route of routes) {
    const served = instanceOfSocketProtoDescription(route)
      ? moduleSocketPath
      : moduleRoutePath;
    route.options.path = served(route.options.path, moduleName);
  }
}

function createHandlerForRoute(
  route: { options: Indexable; returns?: Indexable; grpcFunction: string },
  client: any,
  createMetadata: () => Metadata,
) {
  const handler = (req: ConduitRouteParameters) => {
    const request = {
      params: req.params ? JSON.stringify(req.params) : null,
      urlParams: req.urlParams ? JSON.stringify(req.urlParams) : null,
      queryParams: req.queryParams ? JSON.stringify(req.queryParams) : null,
      bodyParams: req.bodyParams ? JSON.stringify(req.bodyParams) : null,
      path: req.path,
      headers: JSON.stringify(req.headers),
      context: JSON.stringify(req.context),
      cookies: JSON.stringify(req.cookies),
      functionName: route.grpcFunction,
      rawHeaders: req.rawHeaders?.length ? JSON.stringify(req.rawHeaders) : '',
      rawBody: req.rawBody ?? Buffer.alloc(0),
    };
    return new Promise((resolve, reject) => {
      client.route(
        request,
        createMetadata(),
        (err: Error, result: Indexable | string) => {
          if (err) {
            return reject(err);
          }
          resolve(result);
        },
      );
    });
  };

  const options: Indexable = route.options;
  for (const k in options) {
    if (!options.hasOwnProperty(k) || options[k].length === 0) continue;
    try {
      options[k] = JSON.parse(options[k]);
    } catch (e) {}
  }

  const returns = route.returns;
  if (returns) {
    for (const k in returns) {
      if (!returns.hasOwnProperty(k) || returns[k].length === 0) continue;
      try {
        returns[k] = JSON.parse(returns[k]);
      } catch (e) {}
    }
  }

  if (returns) {
    return new ConduitRoute(
      options as ConduitRouteOptions,
      returns as ConduitRouteReturnDefinition,
      handler,
    );
  } else {
    return new ConduitMiddleware(options, route.grpcFunction, handler);
  }
}

function createHandlerForSocket(
  socket: SocketProtoDescription,
  client: Indexable,
  createMetadata: () => Metadata,
) {
  const eventHandlers = new Map<string, ConduitSocketEvent>();
  const events = JSON.parse(socket.events);
  for (const event in events) {
    const handler = (req: ConduitSocketParameters) => {
      const request = {
        event: req.event,
        socketId: req.socketId,
        params: req.params ? JSON.stringify(req.params) : null,
        context: req.context ? JSON.stringify(req.context) : null,
        functionName: events[req.event].grpcFunction,
      };

      return new Promise<EventResponse | JoinRoomResponse>((resolve, reject) => {
        client.socketRoute(
          request,
          createMetadata(),
          (
            err: { code: number; message: string },
            result: EventResponse | JoinRoomResponse,
          ) => {
            if (err) {
              return reject(err);
            }
            resolve(result);
          },
        );
      });
    };

    const socketEvent: ConduitSocketEvent = {
      name: event,
      handler,
    };

    eventHandlers.set(event, socketEvent);
  }

  return new ConduitSocket(socket.options, eventHandlers);
}

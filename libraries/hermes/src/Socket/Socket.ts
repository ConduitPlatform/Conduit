import { deferDuplicatesSubscribe } from './deferSubscribeUntilReady.js';
import { Application, NextFunction, Request, Response } from 'express';
import { createServer, Server as httpServer } from 'http';
import { RemoteSocket, Server as IOServer, ServerOptions, Socket } from 'socket.io';
import { createAdapter } from '@socket.io/redis-streams-adapter';
import { Cluster, Redis } from 'ioredis';
import { ConduitRouter } from '../Router.js';
import { isNil } from 'lodash-es';
import {
  ConduitSocket,
  EventResponse,
  isInstanceOfEventResponse,
  JoinRoomResponse,
  LeaveRoomResponse,
  SocketPush,
} from '../interfaces/index.js';
import ObjectHash from 'object-hash';
import { ConduitError, ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import {
  HermesErrorCodes,
  toErrorResponse,
  toSocketConnectError,
} from '../utils/errors.js';
import { buildSocketMiddlewareParams } from './buildSocketMiddlewareParams.js';
import {
  createSocketGate,
  runWhenAllowed,
  SocketRecoveryCheck,
} from './recoveryCheck.js';
import { socketUserId } from './socketPushUtils.js';
import { resolveEngineNamespacePath } from './resolveEngineNamespacePath.js';
import { markSocketHandshake } from './isSocketHandshake.js';
import {
  createEventBucket,
  DEFAULT_SOCKET_SETTINGS,
  MAX_TIMER_DELAY_MS,
  msUntilTokenExpiry,
  normalizeSocketSettings,
  SocketSettings,
} from './socketLimits.js';
import { userRoom } from './socketUserRooms.js';
import {
  filterRemoteSocketsByUserAndRooms,
  isEngineSocketBackpressured,
} from './socketPushUtils.js';

export class SocketController extends ConduitRouter {
  private readonly httpServer: httpServer;
  private io: IOServer;
  private readonly options: Partial<ServerOptions>;
  private _registeredNamespaces: Map<string, ConduitSocket>;
  private readonly redisClient: Redis | Cluster;
  private recoveryCheck?: SocketRecoveryCheck;
  private settings: SocketSettings;
  private globalMiddlewares: ((
    req: Request,
    res: Response,
    next: NextFunction,
  ) => void)[];

  constructor(
    private readonly port: number,
    grpcSdk: ConduitGrpcSdk,
    expressApp: Application,
    private readonly metrics?: {
      registeredRoutes?: {
        name: string;
      };
    },
    settings: SocketSettings = DEFAULT_SOCKET_SETTINGS,
  ) {
    super(grpcSdk);
    this.settings = normalizeSocketSettings(settings);
    this.httpServer = createServer(expressApp);
    this.options = {
      path: '/realtime',
      cors: {
        origin: '*',
        methods: ['GET', 'POST'],
      },
      maxHttpBufferSize: this.settings.maxHttpBufferSize,
      connectionStateRecovery: {
        // the backup duration of the sessions and the packets
        maxDisconnectionDuration: 2 * 60 * 1000,
        // whether to skip middlewares upon successful recovery
        skipMiddlewares: true,
      },
    };
    this.io = new IOServer(this.httpServer, this.options);
    // Upgraded sockets need an error listener.
    this.httpServer.on('upgrade', (_req, socket) => socket.on('error', () => {}));
    // The adapter also uses pub/sub channels, which keyPrefix doesn't cover,
    // so all of its names carry the deployment prefix explicitly.
    // The adapter subscribes on duplicates of this client right away, which breaks
    // ioredis' ready check on a (re)connecting client: hold SUBSCRIBE back until ready.
    this.redisClient = deferDuplicatesSubscribe(
      grpcSdk.redisManager.getUnprefixedClient(),
      err =>
        ConduitGrpcSdk.Logger.warn(`Socket adapter subscribe failed: ${err.message}`),
    );
    const redisPrefix = grpcSdk.redisManager.prefix;
    // Admin (e.g. :3031) and Router (e.g. :3001) are separate Socket.IO
    // servers that share Redis. The adapter defaults would put both on the
    // same stream, so a database change pushed to admin *and* router is
    // delivered twice to every socket in those rooms.
    const adapterKey = `${redisPrefix}socket.io:${this.port}`;
    this.io.adapter(
      createAdapter(this.redisClient, {
        onlyPlaintext: true,
        streamName: adapterKey,
        channelPrefix: adapterKey,
        sessionKeyPrefix: `${redisPrefix}sio:session:${this.port}:`,
      }),
    );
    this.httpServer.listen(this.port);
    this._registeredNamespaces = new Map();
    this.globalMiddlewares = [];

    this.io.engine.on('connection_error', err => {
      ConduitGrpcSdk.Logger.error(
        `Socket connection error, code: ${err?.code ?? 'N/A'}, message: ${err.message}`,
      );

      ConduitGrpcSdk.Logger.error(
        `Socket connection error, request: ${err?.req ?? 'N/A'}`,
      );
      ConduitGrpcSdk.Logger.error(
        `Socket connection error, context: ${err?.context ?? 'N/A'}`,
      );
    });

    this.io.engine.use((req: any, res: any, next: NextFunction) => {
      markSocketHandshake(req);
      req.path = resolveEngineNamespacePath(req);
      // set by Express on HTTP requests, and read by the middlewares shared with HTTP
      req.originalUrl ??= req.url;
      let index = 0;
      let settled = false;
      const settle: NextFunction = err => {
        if (settled) return;
        settled = true;
        next(err);
      };
      // a global middleware error refuses the handshake
      const refuse = (err: unknown) => {
        ConduitGrpcSdk.Logger.error(
          `Socket middleware failed: ${(err as Error)?.message ?? err}`,
        );
        // always pass an error on
        settle((err as Error) || new Error('Socket middleware failed'));
      };
      // Engine responses lack these. An HTTP middleware only answers itself to refuse.
      res.status = () => res;
      res.json = (body?: { message?: string; conduitCode?: string }) => {
        refuse(new Error(body?.conduitCode ?? body?.message ?? 'refused'));
        return res;
      };
      const run: NextFunction = err => {
        if (settled) return;
        if (err) {
          return settle(err);
        }
        const middleware = this.globalMiddlewares[index++];
        if (!middleware) {
          return settle();
        }
        try {
          const result: unknown = middleware(req, res, run);
          Promise.resolve(result).catch(refuse);
        } catch (e) {
          refuse(e);
        }
      };
      run();
    });
  }

  /**
   * Applies new socket settings. The rate limit and token-expiry switch take effect
   * for connected sockets; the message size limit applies to new connections.
   */
  applySettings(settings: Partial<SocketSettings>) {
    this.settings = normalizeSocketSettings(settings);
    const engine = this.io.engine as unknown as {
      opts: { maxHttpBufferSize?: number };
      ws?: { options?: { maxPayload?: number } };
    };
    engine.opts.maxHttpBufferSize = this.settings.maxHttpBufferSize;
    if (engine.ws?.options) {
      engine.ws.options.maxPayload = this.settings.maxHttpBufferSize;
    }
  }

  registerGlobalMiddleware(
    middleware: (req: Request, res: Response, next: NextFunction) => void,
  ) {
    this.globalMiddlewares.push(middleware);
  }

  /**
   * Sets a check run against `socket.data` for every recovered socket (Socket.IO skips
   * middlewares on connection state recovery). Resolving false or throwing disconnects
   * the socket without invoking the module's recovered handler.
   */
  setSocketRecoveryCheck(check?: SocketRecoveryCheck) {
    this.recoveryCheck = check;
  }

  registerConduitSocket(conduitSocket: ConduitSocket) {
    const namespace = conduitSocket.input.path;
    if (this._registeredNamespaces.has(namespace)) {
      if (
        ObjectHash.sha1(conduitSocket) !==
        ObjectHash.sha1(this._registeredNamespaces.get(namespace)!)
      ) {
        this.removeNamespace(namespace);
        if (this.metrics?.registeredRoutes) {
          ConduitGrpcSdk.Metrics?.increment(this.metrics.registeredRoutes.name, 1, {
            transport: 'socket',
          });
        }
      } else {
        return;
      }
    }

    this._registeredNamespaces.set(namespace, conduitSocket);

    const self = this;
    this.io.of(namespace).use((socket, next) => {
      const readContext = async () => {
        const context = buildSocketMiddlewareParams(socket);
        const r = await self.checkMiddlewares(context, conduitSocket.input.middlewares);
        Object.assign(context.context, r);
        socket.data = context.context;
      };
      readContext()
        .then(() => next())
        .catch((err: Error | ConduitError) => {
          const refusal = toSocketConnectError(err);
          if (refusal.data.status >= 500) ConduitGrpcSdk.Logger.error(err);
          next(refusal);
        });
    });

    this.io.of(namespace).on('connect', socket => {
      // Socket.IO skips middlewares for recovered sockets, so every event (including
      // ones buffered by the client while offline) waits on this gate. Order is preserved.
      const gate = createSocketGate(socket, this.recoveryCheck);
      const userId = socketUserId(socket.data);
      if (userId) {
        socket.join(userRoom(userId));
      }
      const clearExpiryTimer = this.scheduleTokenExpiryDisconnect(socket);
      const allowEvent = createEventBucket(() => this.settings.eventRateLimit);
      let rateLimitNotified = false;

      if (socket.recovered) {
        const recoveredRooms = [...socket.rooms].filter(
          room => room.startsWith('er:') || room.startsWith('database:'),
        );
        void runWhenAllowed(gate, socket, () => {
          const recovered = conduitSocket.executeRecovered({
            event: 'recovered',
            socketId: socket.id,
            context: socket.data,
            params: recoveredRooms,
            recoveredRooms,
          });
          if (!recovered) return;
          return recovered
            .then(res => this.handleResponse(res, socket, namespace))
            .catch(e => {
              ConduitGrpcSdk.Logger.error(e);
              socket.emit('conduit_error', toErrorResponse(e));
            });
        });
      } else {
        conduitSocket
          .executeRequest({
            event: 'connect',
            socketId: socket.id,
            context: socket.data,
          })
          .then(res => this.handleResponse(res, socket, namespace))
          .catch(e => {
            ConduitGrpcSdk.Logger.error(e);
            socket.emit('conduit_error', toErrorResponse(e));
          });
      }

      socket.onAny((event, ...args) => {
        if (!allowEvent()) {
          if (!rateLimitNotified) {
            rateLimitNotified = true;
            socket.emit(
              'conduit_error',
              toErrorResponse(
                new ConduitError(
                  'RESOURCE_EXHAUSTED',
                  429,
                  'Too many socket events',
                  HermesErrorCodes.RATE_LIMIT_EXCEEDED,
                ),
              ),
            );
          }
          return;
        }
        rateLimitNotified = false;
        void runWhenAllowed(gate, socket, () =>
          conduitSocket
            .executeRequest({
              event,
              socketId: socket.id,
              params: args,
              context: socket.data,
            })
            .then(res => this.handleResponse(res, socket, namespace))
            .catch(e => {
              ConduitGrpcSdk.Logger.error(e);
              socket.emit('conduit_error', toErrorResponse(e));
            }),
        );
      });

      socket.on('disconnect', (reason: string) => {
        clearExpiryTimer();
        conduitSocket
          .executeRequest({
            event: 'disconnect',
            socketId: socket.id,
            context: socket.data,
            params: [reason],
          })
          .then(res => this.handleResponse(res, socket, namespace))
          .catch(e => {
            ConduitGrpcSdk.Logger.error(e);
            socket.emit('conduit_error', toErrorResponse(e));
          });
      });
    });
  }

  async handleSocketPush(push: SocketPush): Promise<boolean> {
    const localOnly = push.localOnly === true;
    if (push.event === 'join-room') {
      if (push.rooms.length === 0) return false;
      const filteredSockets = await this.findAndFilterSockets(
        push.receivers,
        push.namespace,
        localOnly,
      );
      for (const socket of filteredSockets) {
        socket.join(push.rooms);
      }
      return true;
    } else if (push.event === 'leave-room') {
      if (push.rooms && push.rooms.length !== 0) {
        const filteredSockets = await this.socketsForRoomPush(push, localOnly);
        for (const socket of filteredSockets) {
          for (const room of push.rooms) {
            socket.leave(room);
          }
        }
      }
      return true;
    } else if (isInstanceOfEventResponse(push)) {
      if (
        (isNil(push.receivers) || push.receivers.length === 0) &&
        push.rooms.length === 0
      ) {
        return false;
      }
      if (push.receivers.length !== 0) {
        const nsp = this.io.of(push.namespace);
        const filteredSockets = await this.findAndFilterSockets(
          push.receivers,
          push.namespace,
          localOnly,
          push.rooms,
        );
        if (push.skipEmptyRooms && filteredSockets.length === 0) {
          return false;
        }
        for (const remote of filteredSockets) {
          const local = localOnly ? nsp.sockets.get(remote.id) : undefined;
          if (
            push.boundedEmit &&
            localOnly &&
            local &&
            this.isLocalSocketBackpressured(local)
          ) {
            ConduitGrpcSdk.Metrics?.increment('event_relays_emit_dropped_total');
            local.disconnect(true);
            continue;
          }
          remote.emit(push.event, push.data);
        }
        return true;
      }
      if (push.rooms.length !== 0) {
        const emitted = await this.emitEventToRooms(push, localOnly);
        if (!emitted) {
          return false;
        }
      }
      return true;
    }
    return false;
  }

  async getLocalRoomUserIds(namespace: string, room: string): Promise<string[]> {
    const sockets = await this.io.of(namespace).in(room).local.fetchSockets();
    const userIds = new Set<string>();
    for (const socket of sockets) {
      const userId = socketUserId(socket.data);
      if (typeof userId === 'string' && userId.length > 0) {
        userIds.add(userId);
      }
    }
    return [...userIds];
  }

  async getLocalRoomsWithPrefix(namespace: string, prefix: string): Promise<string[]> {
    const adapter = this.io.of(namespace).adapter as { rooms?: Map<string, unknown> };
    const rooms = adapter.rooms;
    if (!rooms) {
      return [];
    }
    return [...rooms.keys()].filter(room => room.startsWith(prefix));
  }

  private async emitEventToRooms(push: SocketPush, localOnly: boolean): Promise<boolean> {
    const nsp = this.io.of(push.namespace);
    const localSockets = localOnly ? this.localSocketsInRooms(nsp, push.rooms) : [];
    if (push.skipEmptyRooms || push.boundedEmit) {
      if (localOnly && localSockets.length === 0) {
        return false;
      }
      if (push.boundedEmit && localOnly) {
        for (const socket of localSockets) {
          if (this.isLocalSocketBackpressured(socket)) {
            ConduitGrpcSdk.Metrics?.increment('event_relays_emit_dropped_total');
            socket.disconnect(true);
          }
        }
      }
    }

    const target = nsp.to(push.rooms);
    if (localOnly) {
      target.local.emit(push.event, push.data);
    } else {
      target.emit(push.event, push.data);
    }
    return true;
  }

  private localSocketsInRooms(
    nsp: ReturnType<IOServer['of']>,
    rooms: string[],
  ): Socket[] {
    const sockets: Socket[] = [];
    for (const socket of nsp.sockets.values()) {
      if (rooms.some(room => socket.rooms.has(room))) {
        sockets.push(socket);
      }
    }
    return sockets;
  }

  private isLocalSocketBackpressured(socket: Socket): boolean {
    return isEngineSocketBackpressured(
      socket.conn as unknown as { writeBuffer?: unknown[] },
    );
  }

  private async socketsForRoomPush(
    push: SocketPush,
    localOnly: boolean,
  ): Promise<RemoteSocket<any, any>[]> {
    if (push.receivers.length > 0) {
      return this.findAndFilterSockets(push.receivers, push.namespace, localOnly);
    }
    const nsp = this.io.of(push.namespace);
    const seen = new Set<string>();
    const sockets: RemoteSocket<any, any>[] = [];
    for (const room of push.rooms) {
      const inRoom = localOnly
        ? await nsp.in(room).local.fetchSockets()
        : await nsp.in(room).fetchSockets();
      for (const socket of inRoom) {
        if (!seen.has(socket.id)) {
          seen.add(socket.id);
          sockets.push(socket);
        }
      }
    }
    return sockets;
  }

  private async handleResponse(
    res: EventResponse | JoinRoomResponse | LeaveRoomResponse,
    socket: Socket,
    namespace: string,
  ) {
    if (res.event === 'join-room') {
      if (res.rooms && res.rooms.length !== 0) {
        socket.join(res.rooms);
      }
    } else if (res.event === 'leave-room') {
      if (res.rooms && res.rooms.length !== 0) {
        for (const room of res.rooms) {
          socket.leave(room);
        }
      }
    } else if (isInstanceOfEventResponse(res)) {
      if (
        (!res.receivers || res.receivers.length === 0) &&
        (!res.rooms || res.rooms.length === 0)
      ) {
        socket.emit(res.event, JSON.parse(res.data));
      } else {
        if (res.rooms && res.rooms.length !== 0) {
          this.io.of(namespace).to(res.rooms).emit(res.event, JSON.parse(res.data));
        }
        if (res.receivers && res.receivers.length !== 0) {
          const filteredSockets = await this.findAndFilterSockets(
            res.receivers,
            namespace,
          );
          for (const socket of filteredSockets) {
            socket.emit(res.event, JSON.parse(res.data));
          }
        }
      }
    }
  }

  async findAndFilterSockets(
    userIds: string[],
    namespace: string,
    localOnly: boolean = false,
    rooms: string[] = [],
  ): Promise<RemoteSocket<any, any>[]> {
    if (!userIds || userIds.length === 0) return [];
    // Only the receivers' sockets are fetched (via their user rooms) instead of
    // every socket in the namespace across all nodes.
    const target = this.io.of(namespace).in(userIds.map(userRoom));
    const sockets = localOnly
      ? await target.local.fetchSockets()
      : await target.fetchSockets();
    const byId = new Map(sockets.map(socket => [socket.id, socket]));
    return filterRemoteSocketsByUserAndRooms(
      sockets.map(socket => ({
        id: socket.id,
        data: socket.data,
        rooms: socket.rooms,
      })),
      userIds,
      rooms,
    ).map(filtered => byId.get(filtered.id)!);
  }

  /**
   * Disconnects the socket when its access token (`jwtPayload.exp`) expires, so a
   * long-lived connection can't outlive its token. The setting is checked when the
   * timer fires, so toggling it applies to connected sockets. Returns a function that
   * clears the timer. No-op for contexts without an expiry.
   */
  private scheduleTokenExpiryDisconnect(socket: Socket): () => void {
    const remaining = msUntilTokenExpiry(socket.data);
    if (remaining === undefined) return () => {};
    const expire = () => {
      if (!socket.connected || !this.settings.disconnectOnTokenExpiry) return;
      socket.emit(
        'conduit_error',
        toErrorResponse(
          new ConduitError(
            'UNAUTHENTICATED',
            401,
            'Token has expired',
            HermesErrorCodes.TOKEN_EXPIRED,
          ),
        ),
      );
      socket.disconnect(true);
    };
    if (remaining > MAX_TIMER_DELAY_MS) return () => {};
    // Always via a timer (0 when already expired, e.g. a recovered socket) so the
    // connect handler has registered its disconnect listener first.
    const timer = setTimeout(expire, Math.max(remaining, 0));
    timer.unref?.();
    return () => clearTimeout(timer);
  }

  protected _refreshRouter(): void {
    throw new Error('Method not implemented.');
  }

  private removeNamespace(namespace: string) {
    const ns = this.io.of(namespace);
    ns.disconnectSockets(true);
    ns.removeAllListeners();
    this.io._nsps.delete(namespace);
  }

  shutDown() {
    super.shutDown();
    this.io.close();
    this.httpServer.close();
    const client = this.redisClient;
    // graceful quit, bounded: quit() never settles while Redis is down
    const timeout = new Promise(resolve => setTimeout(resolve, 1000).unref());
    Promise.race([client.quit(), timeout])
      .catch(() => {})
      .finally(() => client.disconnect());
  }
}

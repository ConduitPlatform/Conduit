import { RouteBuilder } from './RouteBuilder.js';
import {
  RequestHandlers,
  SocketEventHandler,
  SocketRequestHandlers,
} from './wrapRouterFunctions.js';
import { wrapFunctionsAsync } from './RoutingUtilities.js';
import {
  Admin,
  ConduitMiddlewareOptions,
  ConduitRouteActions,
  ConduitRouteObject,
  ConduitRouteOptions,
  ConduitGrpcSdk,
  ConduitRouteReturnDefinition,
  ConduitSocketOptions,
  Indexable,
  EventsProtoDescription,
  Router,
  SocketProtoDescription,
} from '@conduitplatform/grpc-sdk';
import { ModuleError } from '../classes/ModuleError.js';
import { authErrors } from '../utilities/authErrors.js';
import { GrpcServer } from '../classes/index.js';
import { createUserHydrator, UserHydrator, UserResolver } from './hydrateUser.js';
import { RoutingController } from './RoutingController.js';
import { RouteLedger, startRouteRegistration } from '../utilities/routeRegistration.js';
import {
  isPermanentRegistrationError,
  registrationRetryDelayForError,
} from '../utilities/registrationRetry.js';

type RouteKind = 'admin' | 'client';

export class RoutingManager {
  private _moduleRoutes: {
    [key: string]: ConduitRouteObject | SocketProtoDescription;
  } = {};
  static ClientController: RoutingController;
  static AdminController: RoutingController;
  /** Set by ManagedModule; used to hydrate context.user on client routes. */
  static grpcSdk?: ConduitGrpcSdk;
  private static userResolver?: UserResolver;
  private static warnedNoResolver = false;
  /** what this module registered (latest set per owner), to announce it again */
  private static readonly ledger = new RouteLedger<RoutingManager>();
  private static stopped = false;
  private _lastPaths?: unknown[];
  private _registrationGeneration = 0;

  /** From now on no registration is started or retried. Part of the module's shutdown. */
  static beginShutdown() {
    RoutingManager.stopped = true;
  }

  private static get shuttingDown() {
    return RoutingManager.stopped || (RoutingManager.grpcSdk?.shuttingDown ?? false);
  }

  /**
   * Registers the route sets this module registered before again (only one kind when
   * given), with core (admin) and the router (client): for when the receiver lost them
   * (core restarted without its state, the router came back empty). Idempotent on the
   * receiving side. Resolves after the first attempt of each; one that fails keeps
   * retrying in the background. Never rejects.
   */
  static async replayAll(kind?: RouteKind): Promise<void> {
    if (RoutingManager.shuttingDown) return;
    await Promise.all(
      RoutingManager.ledger.owners(kind).map(manager => manager.replay()),
    );
  }

  /** Whether this module registered routes of that kind. */
  static hasRegistered(kind: RouteKind): boolean {
    return RoutingManager.ledger.owners(kind).length > 0;
  }

  /** Forgets everything registered (tests, and a module that rebuilds all of its routes). */
  static resetRegistrations() {
    RoutingManager.ledger.clear();
    RoutingManager.stopped = false;
  }

  /**
   * Overrides how users are fetched for hydration (default: grpcSdk.authentication.getUser).
   * Intended for the module that owns the users: the authentication module has no gRPC
   * client to itself and will register a local resolver here.
   */
  static setUserResolver(resolver: UserResolver | undefined) {
    RoutingManager.userResolver = resolver;
  }

  private static resolveUser(): UserResolver | undefined {
    if (RoutingManager.userResolver) return RoutingManager.userResolver;
    const sdk = RoutingManager.grpcSdk;
    if (!sdk) return undefined;
    return async (userId: string) => {
      const auth = sdk.authentication;
      if (!auth) {
        throw new ModuleError(authErrors.USER_LOOKUP_UNAVAILABLE);
      }
      return auth.getUser(userId);
    };
  }

  private _routeHandlers: {
    [key: string]: RequestHandlers | SocketRequestHandlers;
  } = {};
  private readonly isAdmin: boolean = false;

  constructor(
    private readonly _router: Router | Admin,
    private readonly _server: GrpcServer,
  ) {
    if (_router instanceof Admin) {
      this.isAdmin = true;
    }
  }

  get(path: string): RouteBuilder {
    return new RouteBuilder(this).method(ConduitRouteActions.GET).path(path);
  }

  post(path: string): RouteBuilder {
    return new RouteBuilder(this).method(ConduitRouteActions.POST).path(path);
  }

  delete(path: string): RouteBuilder {
    return new RouteBuilder(this).method(ConduitRouteActions.DELETE).path(path);
  }

  update(path: string): RouteBuilder {
    return new RouteBuilder(this).method(ConduitRouteActions.UPDATE).path(path);
  }

  patch(path: string): RouteBuilder {
    return new RouteBuilder(this).method(ConduitRouteActions.PATCH).path(path);
  }

  clear() {
    this._moduleRoutes = {};
    this._routeHandlers = {};
  }

  middleware(input: ConduitMiddlewareOptions, handler: RequestHandlers) {
    const routeObject: ConduitRouteObject = this.parseRouteObject({
      options: input,
      grpcFunction: input.name,
    }) as ConduitRouteObject;
    this._moduleRoutes[routeObject.grpcFunction] = routeObject;
    this._routeHandlers[routeObject.grpcFunction] = handler;
  }

  route(
    input: ConduitRouteOptions,
    type: ConduitRouteReturnDefinition,
    handler: RequestHandlers,
  ) {
    const routeObject: ConduitRouteObject = this.parseRouteObject({
      options: input,
      returns: {
        name: type.name,
        fields: JSON.stringify(type.fields),
      },
      grpcFunction: this.generateGrpcName(input),
    }) as ConduitRouteObject;
    this._moduleRoutes[routeObject.grpcFunction] = routeObject;
    this._routeHandlers[routeObject.grpcFunction] = handler;
  }

  socket(input: ConduitSocketOptions, events: Record<string, SocketEventHandler>) {
    const eventsObj: EventsProtoDescription = {};
    const routeObject: SocketProtoDescription = this.parseRouteObject({
      options: input,
      events: '',
    }) as SocketProtoDescription;
    let primary: string;
    Object.keys(events).forEach((eventName: string) => {
      if (!primary) primary = eventName;
      const event = events[eventName];
      eventsObj[eventName] = {
        grpcFunction: eventName,
        params: JSON.stringify(event.params),
        returns: {
          name: event.returnType?.name ?? '',
          fields: JSON.stringify(event.returnType?.fields),
        },
      };
      this._routeHandlers[eventName] = event.handler;
    });
    routeObject.events = JSON.stringify(eventsObj);

    this._moduleRoutes[primary!] = routeObject;
  }

  /**
   * @returns whether the routes were registered by the first attempt (otherwise they
   * keep being retried in the background); never rejects because of the receiver.
   */
  async registerRoutes(): Promise<boolean> {
    if (Object.keys(this._routeHandlers).length === 0) return true;
    const hydrations: { [name: string]: { options: Indexable; hydrator: UserHydrator } } =
      {};
    if (!this.isAdmin) {
      for (const [name, route] of Object.entries(this._moduleRoutes)) {
        const options = (route as ConduitRouteObject).options as Indexable;
        const hydrator = createUserHydrator(options, RoutingManager.resolveUser);
        if (!hydrator) continue;
        // A socket route is keyed by its first event; every event handler hydrates.
        const names =
          'events' in route
            ? Object.keys(JSON.parse((route as SocketProtoDescription).events || '{}'))
            : [name];
        for (const n of names) hydrations[n] = { options, hydrator };
        if (
          !RoutingManager.grpcSdk &&
          !RoutingManager.userResolver &&
          !RoutingManager.warnedNoResolver
        ) {
          RoutingManager.warnedNoResolver = true;
          ConduitGrpcSdk.Logger.warn(
            'User hydration is needed but RoutingManager.grpcSdk is not set; hydration will fail',
          );
        }
      }
    }
    const modifiedFunctions: {
      [name: string]: (call: any, callback: any) => void;
    } = wrapFunctionsAsync(
      this._routeHandlers,
      this.isAdmin ? 'admin' : 'client',
      hydrations,
      this.declaredErrors(),
    );
    if (this.isAdmin) {
      RoutingManager.AdminController.setRoutes(modifiedFunctions);
    } else {
      RoutingManager.ClientController.setRoutes(modifiedFunctions);
    }
    const paths = Object.values(this._moduleRoutes);
    RoutingManager.ledger.record(this, this.kind, Object.keys(this._moduleRoutes));
    return this.register(paths);
  }

  private get kind(): RouteKind {
    return this.isAdmin ? 'admin' : 'client';
  }

  /** Announces the routes registered last once more. */
  replay(): Promise<boolean> {
    if (!this._lastPaths) return Promise.resolve(true);
    return this.register(this._lastPaths);
  }

  /**
   * Sends the routes to their receiver and, when that fails, keeps trying in the
   * background with backoff (it never rejects: callers mostly do not await it, and a
   * rejection nobody handles ends the process). One outage is logged once, and its end
   * once. A newer call on this manager, or shutdown, stops the retries of an older one.
   * @returns whether the first attempt succeeded
   */
  private register(paths: unknown[]): Promise<boolean> {
    this._lastPaths = paths;
    const generation = ++this._registrationGeneration;
    const target = this.isAdmin ? 'core' : 'the router';
    const { first, done } = startRouteRegistration({
      // the newest paths: a retry started before a newer registerRoutes() must not undo it
      register: () => this._router.register((this._lastPaths ?? paths) as any),
      sleep: ms =>
        new Promise<void>(resolve => {
          setTimeout(resolve, ms).unref();
        }),
      // A routing manager is built again on every config update, so the newer
      // registration of the same routes may belong to another instance: once the
      // ledger holds that one instead of this one, this one's retries are stale and
      // would put the old route set back over the new one.
      shouldStop: () =>
        RoutingManager.shuttingDown ||
        generation !== this._registrationGeneration ||
        !RoutingManager.ledger.includes(this),
      isPermanent: isPermanentRegistrationError,
      retryDelayMs: registrationRetryDelayForError,
      onStillFailing: (failures, err) =>
        ConduitGrpcSdk.Logger.warn(
          `Still failing to register ${this.kind} routes with ${target} after ${failures} attempts, last error: ${
            (err as Error)?.message ?? err
          }`,
        ),
      onOutage: err =>
        ConduitGrpcSdk.Logger.warn(
          `Failed to register ${this.kind} routes with ${target}: ${
            (err as Error)?.message ?? err
          }. Retrying until it succeeds`,
        ),
      onRecovered: failures =>
        ConduitGrpcSdk.Logger.info(
          `Registered ${this.kind} routes with ${target} after ${failures} failed attempt(s)`,
        ),
      onRefused: err =>
        ConduitGrpcSdk.Logger.error(
          `Registering ${this.kind} routes with ${target} was refused, not retrying: ${
            (err as Error)?.message ?? err
          }`,
        ),
    });
    done.catch(err => ConduitGrpcSdk.Logger.error(err));
    return first;
  }

  /** conduitCodes each HTTP route lists in its `errors` option, keyed by handler name. */
  private declaredErrors(): { [name: string]: ReadonlySet<string> } {
    const declared: { [name: string]: ReadonlySet<string> } = {};
    for (const [name, route] of Object.entries(this._moduleRoutes)) {
      if ('events' in route) continue;
      const errors = (route as ConduitRouteObject).options?.errors;
      if (!Array.isArray(errors)) continue;
      declared[name] = new Set(errors.map(e => e.conduitCode));
    }
    return declared;
  }

  private generateGrpcName(options: ConduitRouteOptions) {
    if (options.name) {
      return options.name.charAt(0).toUpperCase() + options.name.slice(1);
    } else {
      const name =
        options.action.charAt(0) +
        options.action.slice(1).toLowerCase() +
        this.extractNameFromPath(options.path);
      return name.charAt(0).toUpperCase() + name.slice(1);
    }
  }

  private extractNameFromPath(path: string) {
    path = path.replace(/[-:]/g, '/');
    return path
      .split('/')
      .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
      .join('');
  }

  private parseRouteObject(
    routeObject: any,
  ): ConduitRouteObject | SocketProtoDescription {
    if (!routeObject.options.middlewares) {
      routeObject.options.middlewares = [];
    }
    for (const option in routeObject.options) {
      if (!routeObject.options.hasOwnProperty(option)) continue;
      if (option === 'middlewares' || option === 'errors') continue;
      if (
        typeof routeObject.options[option] === 'string' ||
        routeObject.options[option] instanceof String
      )
        continue;
      if (
        typeof routeObject.options[option] === 'boolean' ||
        routeObject.options[option] instanceof Boolean
      )
        continue;
      routeObject.options[option] = JSON.stringify(routeObject.options[option]);
    }
    return routeObject;
  }
}

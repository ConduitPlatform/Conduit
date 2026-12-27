import { NotificationTokensHandler } from '../handlers/push/notification-tokens.js';
import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteReturnDefinition,
  TYPE,
} from '@conduitplatform/grpc-sdk';
import {
  ConduitBoolean,
  ConduitDate,
  ConduitNumber,
  ConduitString,
  GrpcServer,
  RoutingManager,
} from '@conduitplatform/module-tools';
import { Notification, NotificationToken } from '../models/index.js';
import { PushService } from '../services/push.service.js';
import { errors } from '../errors.js';

export class PushNotificationsRoutes {
  private readonly handlers: NotificationTokensHandler;
  private _routingManager: RoutingManager;

  constructor(
    readonly server: GrpcServer,
    private readonly grpcSdk: ConduitGrpcSdk,
    pushService: PushService,
  ) {
    this.handlers = new NotificationTokensHandler(pushService);
    this._routingManager = new RoutingManager(this.grpcSdk.router!, server);
  }

  /** Also under the paths of the push-notifications module of 0.16, which older apps call. */
  private route(...[input, ...rest]: Parameters<RoutingManager['route']>) {
    this._routingManager.route(input, ...rest);
    this._routingManager.route(
      { ...input, path: `/pushNotifications${input.path}` },
      ...rest,
    );
  }

  async registerRoutes() {
    this._routingManager.clear();

    this.route(
      {
        bodyParams: {
          token: ConduitString.Required,
          platform: ConduitString.Required,
        },
        action: ConduitRouteActions.POST,
        description: 'Sets the given notification token for a user.',
        middlewares: ['authMiddleware'],
        path: '/token',
        errors: [
          errors.PUSH_NOT_CONFIGURED,
          errors.PUSH_PLATFORM_UNSUPPORTED,
          errors.PUSH_PROVIDER_ERROR,
          errors.COMMUNICATIONS_DATABASE_ERROR,
        ],
      },
      new ConduitRouteReturnDefinition('SetNotificationTokenResponse', {
        newTokenDocument: NotificationToken.getInstance().fields,
      }),
      this.handlers.setNotificationToken.bind(this.handlers),
    );

    this.route(
      {
        queryParams: {
          platform: ConduitString.Optional,
        },
        action: ConduitRouteActions.DELETE,
        description: 'Removes tokens for a user (optionally for specific platform).',
        middlewares: ['authMiddleware'],
        path: '/token',
        errors: [errors.COMMUNICATIONS_DATABASE_ERROR],
      },
      new ConduitRouteReturnDefinition('ClearNotificationTokenResponse', 'String'),
      this.handlers.clearNotificationTokens.bind(this.handlers),
    );

    this.route(
      {
        queryParams: {
          read: ConduitBoolean.Optional,
          skip: ConduitNumber.Optional,
          limit: ConduitNumber.Optional,
          platform: ConduitString.Optional,
        },
        action: ConduitRouteActions.GET,
        description: 'Get User notifications',
        middlewares: ['authMiddleware'],
        path: '/notifications',
        errors: [errors.COMMUNICATIONS_DATABASE_ERROR],
      },
      new ConduitRouteReturnDefinition('GetNotificationsResponse', {
        notifications: [Notification.name],
        count: TYPE.Number,
        unreadCount: TYPE.Number,
      }),
      this.handlers.getUserNotifications.bind(this.handlers),
    );

    this.route(
      {
        bodyParams: {
          before: ConduitDate.Optional,
          id: ConduitString.Optional,
        },
        action: ConduitRouteActions.PATCH,
        description: 'Read user notifications.',
        middlewares: ['authMiddleware'],
        path: '/notifications',
        errors: [
          errors.NOTIFICATION_READ_PARAMS_REQUIRED,
          errors.NOTIFICATION_NOT_FOUND,
          errors.COMMUNICATIONS_DATABASE_ERROR,
        ],
      },
      new ConduitRouteReturnDefinition('ReadNotificationsResponse', 'String'),
      this.handlers.readUserNotification.bind(this.handlers),
    );

    await this._routingManager.registerRoutes();
  }
}

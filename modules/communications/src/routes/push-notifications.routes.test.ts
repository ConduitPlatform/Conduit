import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { DatabaseProvider } from '@conduitplatform/grpc-sdk';
import { RoutingManager } from '@conduitplatform/module-tools';
import { NotificationToken } from '../models/index.js';
import { PushNotificationsRoutes } from './push-notifications.routes.js';

it('serves the push routes at the paths of 0.16 too', async t => {
  NotificationToken.getInstance({} as DatabaseProvider);
  const served: string[] = [];
  t.mock.method(RoutingManager.prototype, 'route', ((input: any) => {
    served.push(`${input.action} ${input.path}`);
  }) as RoutingManager['route']);
  t.mock.method(RoutingManager.prototype, 'registerRoutes', async () => true);

  const routes = new PushNotificationsRoutes({} as any, {} as any, {} as any);
  await routes.registerRoutes();

  const paths = [
    'POST /token',
    'DELETE /token',
    'GET /notifications',
    'PATCH /notifications',
  ];
  const old = paths.map(path => path.replace(' ', ' /pushNotifications'));
  assert.deepEqual(served.sort(), [...paths, ...old].sort());
});

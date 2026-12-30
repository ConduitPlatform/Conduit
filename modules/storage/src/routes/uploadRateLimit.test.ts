import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { DatabaseProvider } from '@conduitplatform/grpc-sdk';
import { ConfigController, RoutingManager } from '@conduitplatform/module-tools';
import convict from 'convict';
import AppConfigSchema from '../config/config.js';
import { File } from '../models/index.js';
import { StorageRoutes } from './index.js';

it('limits the upload routes as the settings say', async t => {
  File.getInstance({} as DatabaseProvider);
  const limits: Record<string, unknown> = {};
  t.mock.method(RoutingManager.prototype, 'route', ((input: any) => {
    if (input.rateLimit) limits[`${input.action} ${input.path}`] = input.rateLimit;
  }) as RoutingManager['route']);
  t.mock.method(RoutingManager.prototype, 'registerRoutes', async () => true);
  const handlers = new Proxy({}, { get: () => () => {} });
  const routes = new StorageRoutes({} as any, {} as any, handlers as any);
  const uploads = [
    'POST /storage/file',
    'POST /storage/upload',
    'PATCH /storage/upload/:id',
    'PATCH /storage/file/:id',
  ];
  const settings = convict(AppConfigSchema);

  for (const limit of [
    { maxRequests: 60, resetInterval: 3600 },
    { maxRequests: 500, resetInterval: 60 },
  ]) {
    settings.load({ uploadRateLimit: limit });
    ConfigController.getInstance().config = settings.getProperties();
    await routes.registerRoutes(true);
    assert.deepEqual(limits, Object.fromEntries(uploads.map(route => [route, limit])));
  }
});

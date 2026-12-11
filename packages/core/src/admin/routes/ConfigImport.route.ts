import {
  ConduitRouteActions,
  ConduitRouteParameters,
  ConduitRouteReturnDefinition,
  TYPE,
  parseErrorPayload,
} from '@conduitplatform/grpc-sdk';
import { ConduitJson } from '@conduitplatform/module-tools';
import { ConduitRoute } from '@conduitplatform/hermes';
import AdminModule from '../AdminModule.js';
import { assertSuperAdmin } from '../utils/superAdmin.js';
import { getConfigSchemas, restoreImportedConfigs } from '../utils/exportConfigs.js';

type SetConfig = (config: { newConfig: string }) => Promise<{ updatedConfig: string }>;
type ModuleConfigClient = { setConfig: SetConfig };

export function getConfigImportRoute(admin: AdminModule) {
  const { grpcSdk, configManager } = admin;

  return new ConduitRoute(
    {
      path: '/config/import',
      action: ConduitRouteActions.POST,
      description:
        'Imports module configs in bulk. Same shape as GET /config (config.modules).',
      bodyParams: {
        config: { type: TYPE.JSON, required: true },
      },
    },
    new ConduitRouteReturnDefinition('ConfigImportRoute', {
      results: ConduitJson.Required,
    }),
    async (params: ConduitRouteParameters) => {
      assertSuperAdmin(params);
      const config = params.params?.config as
        { modules?: Record<string, object> } | undefined;
      const modules = config?.modules ?? {};
      const results: Record<string, { success: boolean; error?: string }> = {};

      const importable = Object.fromEntries(
        Object.entries(modules).filter(([moduleName]) => moduleName !== 'core'),
      );
      const restored = await restoreImportedConfigs(
        importable,
        configManager,
        await getConfigSchemas(grpcSdk),
      );

      for (const moduleName of Object.keys(modules)) {
        try {
          if (moduleName === 'core') {
            results[moduleName] = {
              success: false,
              error: 'Core config import not supported via this route',
            };
            continue;
          }
          if (moduleName === 'admin') {
            const updated =
              (await configManager.adminModule?.setConfig(restored[moduleName])) ??
              restored[moduleName];
            await configManager.set(moduleName, updated);
            results[moduleName] = { success: true };
            continue;
          }
          const client = grpcSdk.getModuleClient(moduleName) as unknown as
            ModuleConfigClient | undefined;
          if (!client?.setConfig) {
            results[moduleName] = { success: false, error: 'Module not available' };
            continue;
          }
          const response = await client.setConfig({
            newConfig: JSON.stringify(restored[moduleName]),
          });
          await configManager.set(moduleName, JSON.parse(response.updatedConfig));
          results[moduleName] = { success: true };
        } catch (e) {
          results[moduleName] = { success: false, error: parseErrorPayload(e).message };
        }
      }

      return { results };
    },
  );
}

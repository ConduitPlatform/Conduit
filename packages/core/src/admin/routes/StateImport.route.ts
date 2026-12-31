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

type ModuleImportClient = {
  getExportableResources: (req: object) => Promise<{ resources: string }>;
  importResources: (req: { data: string }) => Promise<{ result: string }>;
};

interface StateImportBody {
  configs?: { modules: Record<string, object> };
  modules?: Record<string, Record<string, unknown[]>>;
}

export function getStateImportRoute(admin: AdminModule) {
  return new ConduitRoute(
    {
      path: '/state/import',
      action: ConduitRouteActions.POST,
      description:
        'Imports full Conduit state: applies configs first, then module resources in priority order.',
      bodyParams: {
        configs: { type: TYPE.JSON, required: false },
        modules: { type: TYPE.JSON, required: false },
      },
    },
    new ConduitRouteReturnDefinition('StateImportRoute', {
      configResults: ConduitJson.Required,
      moduleResults: ConduitJson.Required,
    }),
    async (params: ConduitRouteParameters) => {
      assertSuperAdmin(params);
      const { grpcSdk, configManager } = admin;

      const body = (params.params ?? {}) as StateImportBody;
      const configResults: Record<string, { success: boolean; error?: string }> = {};
      const moduleResults: Record<string, Record<string, unknown>> = {};

      if (body.configs?.modules) {
        const importable = Object.fromEntries(
          Object.entries(body.configs.modules).filter(([name]) => name !== 'core'),
        );
        const restored = await restoreImportedConfigs(
          importable,
          configManager,
          await getConfigSchemas(grpcSdk),
        );
        for (const moduleName of Object.keys(body.configs.modules)) {
          try {
            if (moduleName === 'core') {
              configResults[moduleName] = {
                success: false,
                error: 'Core config import not supported via this route',
              };
            } else if (moduleName === 'admin') {
              let updated = restored[moduleName];
              if (configManager.adminModule) {
                updated = (await configManager.adminModule.setConfig(updated)) ?? updated;
              }
              await configManager.set(moduleName, updated);
              configResults[moduleName] = { success: true };
            } else {
              const client = grpcSdk.getModuleClient(moduleName) as any;
              if (client?.setConfig) {
                const response = await client.setConfig({
                  newConfig: JSON.stringify(restored[moduleName]),
                });
                await configManager.set(moduleName, JSON.parse(response.updatedConfig));
                configResults[moduleName] = { success: true };
              } else {
                configResults[moduleName] = {
                  success: false,
                  error: 'Module not available',
                };
              }
            }
          } catch (e) {
            configResults[moduleName] = {
              success: false,
              error: parseErrorPayload(e).message,
            };
          }
        }
      }

      if (body.modules && Object.keys(body.modules).length > 0) {
        const moduleNames = Object.keys(body.modules);
        const withPriority: { moduleName: string; priority: number }[] = [];

        for (const moduleName of moduleNames) {
          const client = grpcSdk.getModuleClient(moduleName) as unknown as
            ModuleImportClient | undefined;
          if (!client?.getExportableResources || !client?.importResources) {
            moduleResults[moduleName] = { error: 'Module does not support import' };
            continue;
          }
          try {
            const res = await client.getExportableResources({});
            const resources = JSON.parse(res.resources || '[]') as {
              type: string;
              priority: number;
            }[];
            const typesInPayload = Object.keys(body.modules[moduleName] ?? {});
            const minPriority =
              resources
                .filter(r => typesInPayload.includes(r.type))
                .reduce((min, r) => Math.min(min, r.priority), Number.MAX_SAFE_INTEGER) ??
              50;
            withPriority.push({ moduleName, priority: minPriority });
          } catch (_) {
            withPriority.push({ moduleName, priority: 50 });
          }
        }

        withPriority.sort((a, b) => a.priority - b.priority);

        for (const { moduleName } of withPriority) {
          const data = body.modules[moduleName];
          if (!data) continue;
          const client = grpcSdk.getModuleClient(
            moduleName,
          ) as unknown as ModuleImportClient;
          try {
            const result = await client.importResources({ data: JSON.stringify(data) });
            moduleResults[moduleName] = JSON.parse(result.result || '{}');
          } catch (e) {
            moduleResults[moduleName] = { error: parseErrorPayload(e).message };
          }
        }
      }

      return { configResults, moduleResults };
    },
  );
}

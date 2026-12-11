import {
  ConduitGrpcSdk,
  ConduitRouteActions,
  ConduitRouteParameters,
  ConduitRouteReturnDefinition,
} from '@conduitplatform/grpc-sdk';
import { ConduitBoolean, ConduitJson } from '@conduitplatform/module-tools';
import { ConduitRoute } from '@conduitplatform/hermes';
import { ServiceRegistry } from '../../service-discovery/ServiceRegistry.js';
import AdminModule from '../AdminModule.js';
import { assertSuperAdmin } from '../utils/superAdmin.js';
import { buildExportConfigs, getConfigSchemas } from '../utils/exportConfigs.js';

type ModuleExportClient = {
  getExportableResources: (req: object) => Promise<{ resources: string }>;
  exportResources: (req: { resourceTypes: string[] }) => Promise<{ data: string }>;
};

export function getStateExportRoute(admin: AdminModule) {
  return new ConduitRoute(
    {
      path: '/state/export',
      action: ConduitRouteActions.GET,
      description:
        'Exports full Conduit state: all module configs and exportable resources from each module. Secrets are redacted unless includeSecrets is set.',
      queryParams: {
        includeSecrets: ConduitBoolean.Optional,
      },
    },
    new ConduitRouteReturnDefinition('StateExportRoute', {
      configs: ConduitJson.Required,
      modules: ConduitJson.Required,
    }),
    async (params: ConduitRouteParameters) => {
      assertSuperAdmin(params);
      const { grpcSdk } = admin;
      const includeSecrets = params.params?.includeSecrets === true;
      if (includeSecrets) {
        ConduitGrpcSdk.Logger.warn('State export requested with secrets included');
      }
      const rawConfigs: Record<string, object> = {};
      const sortedConfigModules = [
        'core',
        'admin',
        ...ServiceRegistry.getInstance().getRegisteredModules(),
      ].sort();
      for (const moduleName of sortedConfigModules) {
        const raw = await grpcSdk.state!.getKey(`moduleConfigs.${moduleName}`);
        if (raw) rawConfigs[moduleName] = JSON.parse(raw);
      }
      const configs = {
        modules: buildExportConfigs(
          rawConfigs,
          await getConfigSchemas(grpcSdk),
          includeSecrets,
        ),
      };

      const modules: Record<string, Record<string, unknown[]>> = {};
      const registered = ServiceRegistry.getInstance().getRegisteredModules();

      for (const moduleName of registered) {
        const client = grpcSdk.getModuleClient(moduleName) as unknown as
          ModuleExportClient | undefined;
        if (!client?.getExportableResources || !client?.exportResources) continue;

        try {
          const res = await client.getExportableResources({});
          const resources = JSON.parse(res.resources || '[]') as {
            type: string;
            priority: number;
          }[];
          if (resources.length === 0) continue;

          const exportRes = await client.exportResources({ resourceTypes: [] });
          const data = JSON.parse(exportRes.data || '{}') as Record<string, unknown[]>;
          if (Object.keys(data).length > 0) modules[moduleName] = data;
        } catch (_) {
          // Module may not support export or be unavailable; skip
        }
      }

      return { configs, modules };
    },
  );
}

import {
  ConduitRouteActions,
  ConduitRouteParameters,
  ConduitRouteReturnDefinition,
} from '@conduitplatform/grpc-sdk';
import { ConduitRoute } from '@conduitplatform/hermes';
import { isNil } from 'lodash-es';
import { ConduitBoolean, ConduitString } from '@conduitplatform/module-tools';
import { findAdminByAuthorization } from '../utils/optionalAdmin.js';
import { ServiceRegistry } from '../../service-discovery/ServiceRegistry.js';

export function getModulesRoute() {
  return new ConduitRoute(
    {
      path: '/config/modules',
      action: ConduitRouteActions.GET,
      description: `Returns as array of currently available modules, providing information about their service.`,
      queryParams: {
        sortByName: ConduitBoolean.Optional,
      },
    },
    new ConduitRouteReturnDefinition('GetModules', {
      modules: [
        {
          moduleName: ConduitString.Required,
          url: ConduitString.Required,
          serving: ConduitBoolean.Required,
        },
      ],
    }),
    async (call: ConduitRouteParameters) => {
      const sortByName = call.params!.sortByName;
      const details = ServiceRegistry.getInstance().getModuleDetailsList();
      // reachable without authentication; module URLs are only revealed to admins
      const isAdmin =
        !isNil(call.context?.admin) ||
        !isNil(
          await findAdminByAuthorization(
            call.headers?.authorization ?? call.headers?.Authorization,
          ),
        );
      const modules = isAdmin
        ? details
        : details?.map(module => ({ ...module, url: '' }));
      if (!isNil(sortByName)) {
        if (sortByName) modules!.sort((a, b) => a.moduleName.localeCompare(b.moduleName));
        else modules!.sort((a, b) => b.moduleName.localeCompare(a.moduleName));
      }
      return { modules };
    },
  );
}

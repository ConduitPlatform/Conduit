import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';

export function assertSuperAdmin(params: { context?: Record<string, any> } | undefined) {
  if (params?.context?.admin?.isSuperAdmin !== true) {
    throw new ModuleError(errors.SUPER_ADMIN_REQUIRED);
  }
}

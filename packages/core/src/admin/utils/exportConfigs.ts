import type { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import {
  containsRedactedMarker,
  ModuleError,
  redactSensitiveConfig,
  restoreRedactedSecrets,
} from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';
import CoreConfigRawSchema from '../../config/index.js';
import AdminConfigRawSchema from '../config/index.js';

/** Redacts every module config unless secrets were explicitly requested. */
export function buildExportConfigs(
  rawConfigs: Record<string, object>,
  schemas: Record<string, unknown>,
  includeSecrets: boolean,
) {
  if (includeSecrets) return { ...rawConfigs };
  return Object.fromEntries(
    Object.entries(rawConfigs).map(([moduleName, config]) => [
      moduleName,
      redactSensitiveConfig(config, schemas[moduleName]),
    ]),
  );
}

/** Fills redacted placeholders in an incoming config from the stored one, rejecting any left over. */
export function restoreImportedConfig<T extends object>(
  incoming: T,
  current: T | null | undefined,
  schema?: unknown,
) {
  const restored = current ? restoreRedactedSecrets(incoming, current, schema) : incoming;
  if (containsRedactedMarker(restored)) {
    throw new ModuleError({
      ...errors.CONFIG_VALIDATION_FAILED,
      message: 'Configuration contains redacted placeholder values',
    });
  }
  return restored;
}

/** Same as `restoreImportedConfig` for a set of modules, naming those that still have placeholders. */
export async function restoreImportedConfigs(
  incoming: Record<string, object>,
  configManager: { get(moduleName: string): Promise<object | null | undefined> },
  schemas: Record<string, unknown>,
) {
  const restored: Record<string, object> = {};
  const unresolved: string[] = [];
  for (const [moduleName, config] of Object.entries(incoming)) {
    const current = await configManager.get(moduleName);
    restored[moduleName] = current
      ? restoreRedactedSecrets(config, current, schemas[moduleName])
      : config;
    if (containsRedactedMarker(restored[moduleName])) unresolved.push(moduleName);
  }
  if (unresolved.length > 0) {
    throw new ModuleError({
      ...errors.CONFIG_VALIDATION_FAILED,
      message: `Configuration contains redacted placeholder values (modules: ${unresolved.join(', ')})`,
    });
  }
  return restored;
}

/** Config schemas by module name: core, admin and those registered by modules in the stored state. */
export async function getConfigSchemas(grpcSdk: ConduitGrpcSdk) {
  const schemas: Record<string, unknown> = {};
  try {
    const raw = await grpcSdk.state!.getState();
    const state = raw ? JSON.parse(raw) : undefined;
    for (const module of state?.modules ?? []) {
      if (module?.name && module.configSchema) schemas[module.name] = module.configSchema;
    }
  } catch {
    // fall back to name based redaction
  }
  schemas.core = CoreConfigRawSchema;
  schemas.admin = AdminConfigRawSchema;
  return schemas;
}

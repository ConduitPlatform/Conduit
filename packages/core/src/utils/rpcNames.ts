/** Every RPC of the Config service (core.proto): served gated until core is ready. */
export const CONFIG_RPCS = [
  'get',
  'getServerConfig',
  'getRedisDetails',
  'configure',
  'moduleExists',
  'registerModule',
  'moduleList',
  'watchModules',
  'moduleHealthProbe',
  'getModuleUrlByName',
  'deleteConfig',
] as const;

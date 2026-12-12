// pm2 sends SIGINT by default (modules skip the drain for it); this is above the module's
// worst case, drain + shutdown (SHUTDOWN_DRAIN_MS + SHUTDOWN_TIMEOUT_MS = 20s), so pm2 never SIGKILLs first.
const KILL_TIMEOUT_MS = 25000;

module.exports = {
  apps: [
    {
      name: 'core',
      kill_timeout: KILL_TIMEOUT_MS,
      script: './packages/core/bundle/index.js',
      env: {
        NODE_ENV: 'production',
      },
    },
    {
      name: 'database',
      kill_timeout: KILL_TIMEOUT_MS,
      script: './modules/database/bundle/index.js',
      env: {
        CONDUIT_SERVER: '0.0.0.0:55152',
        GRPC_PORT: '55160',
      },
    },
    {
      name: 'router',
      kill_timeout: KILL_TIMEOUT_MS,
      script: './modules/router/bundle/index.js',
      env: {
        CONDUIT_SERVER: '0.0.0.0:55152',
        GRPC_PORT: '55161',
      },
    },
    {
      name: 'authentication',
      kill_timeout: KILL_TIMEOUT_MS,
      script: './modules/authentication/bundle/index.js',
      env: {
        CONDUIT_SERVER: '0.0.0.0:55152',
        GRPC_PORT: '55162',
      },
    },
    {
      name: 'authorization',
      kill_timeout: KILL_TIMEOUT_MS,
      script: './modules/authorization/bundle/index.js',
      env: {
        CONDUIT_SERVER: '0.0.0.0:55152',
        GRPC_PORT: '55169',
      },
    },
    {
      name: 'communications',
      kill_timeout: KILL_TIMEOUT_MS,
      script: './modules/communications/bundle/index.js',
      env: {
        CONDUIT_SERVER: '0.0.0.0:55152',
        GRPC_PORT: '55164',
      },
    },
    {
      name: 'storage',
      kill_timeout: KILL_TIMEOUT_MS,
      script: './modules/storage/bundle/index.js',
      env: {
        CONDUIT_SERVER: '0.0.0.0:55152',
        GRPC_PORT: '55168',
      },
    },
    {
      name: 'chat',
      kill_timeout: KILL_TIMEOUT_MS,
      script: './modules/chat/bundle/index.js',
      env: {
        CONDUIT_SERVER: '0.0.0.0:55152',
        GRPC_PORT: '55170',
      },
    },
  ],
};

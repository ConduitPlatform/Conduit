#!/usr/bin/env node

import { Core } from '../Core.js';
import { isNaN } from 'lodash-es';
import { assertGrpcKeyConfigured } from '@conduitplatform/module-tools';
import { assertMasterKeyConfigured } from '../admin/utils/masterKey.js';
import { installShutdownHandlers } from '../shutdown.js';

bootstrap();

function bootstrap() {
  assertMasterKeyConfigured();
  assertGrpcKeyConfigured();
  const grpcPort = getGrpcPort();
  const core = Core.getInstance(grpcPort);
  installShutdownHandlers(core.grpcServer);
}

function getGrpcPort() {
  const value = process.env['GRPC_PORT'] ?? '55152';
  const port = parseInt(value, 10);
  if (isNaN(port) || port < 0) {
    throw new Error(`Invalid gRPC port value: ${port}`);
  }
  return port;
}

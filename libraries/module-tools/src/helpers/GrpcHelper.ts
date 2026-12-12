import {
  loadPackageDefinition,
  Server,
  ServerCredentials,
  UntypedServiceImplementation,
} from '@grpc/grpc-js';

import protoLoader from '@grpc/proto-loader';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { connectionAgeOptions } from '../utilities/envNumbers.js';

// the server is recreated on service refreshes: warn about the setting once
let warnedConnectionAge = false;

export function createServer(
  port: string,
  defaultMaxConnectionAgeMs?: number,
): Promise<{ server: Server; port: number }> {
  const grpcServer: Server = new Server({
    'grpc.max_receive_message_length': 1024 * 1024 * 100,
    'grpc.max_send_message_length': 1024 * 1024 * 100,
    ...connectionAgeOptions(
      process.env,
      msg => {
        if (warnedConnectionAge) return;
        warnedConnectionAge = true;
        ConduitGrpcSdk.Logger.warn(msg);
      },
      defaultMaxConnectionAgeMs,
    ),
  });
  return new Promise((resolve, reject) => {
    grpcServer.bindAsync(port, ServerCredentials.createInsecure(), (err, port) => {
      if (err) {
        reject(err);
      } else {
        resolve({
          server: grpcServer,
          port,
        });
      }
    });
  });
}

export function addServiceToServer(
  server: Server,
  protoPath: string,
  descriptorObject: string,
  functions: { [name: string]: Function },
) {
  const packageDefinition = protoLoader.loadSync(protoPath, {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const protoDescriptor = loadPackageDefinition(packageDefinition);
  const objs = descriptorObject.split('.');
  let descObj: any = protoDescriptor;
  objs.forEach((r: string) => {
    descObj = descObj[r] as any;
  });

  server.addService(descObj.service, functions as UntypedServiceImplementation);
}

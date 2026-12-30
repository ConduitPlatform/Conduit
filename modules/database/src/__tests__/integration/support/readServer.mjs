// The built module's read handlers behind its gRPC server, in a process whose heap can be
// limited. Takes the uri of a MongoDB database and prints the port it listens on.
import path from 'node:path';
import { GrpcServer } from '@conduitplatform/module-tools';
import { ConduitSchema } from '@conduitplatform/grpc-sdk';

const dist = path.resolve(import.meta.dirname, '../../../../dist');
const { default: DatabaseModule } = await import(`${dist}/Database.js`);
const { MongooseAdapter } = await import(`${dist}/adapters/mongoose-adapter/index.js`);
const models = await import(`${dist}/models/index.js`);

const adapter = new MongooseAdapter(process.argv[2]);
await adapter.init({
  bus: { publish: () => {}, subscribe: () => {} },
  state: { tryAcquireLock: async () => ({}), releaseLock: async () => {} },
  isAvailable: () => false,
});
for (const model of [models.DeclaredSchema, models.MigratedSchemas, models.Views]) {
  await adapter.registerSystemSchema(model);
}
for (const [name, fields] of Object.entries(JSON.parse(process.argv[3]))) {
  const options = { timestamps: false, conduit: {} };
  const schema = new ConduitSchema(name, fields, options, name.toLowerCase());
  schema.ownerModule = 'reads';
  await adapter.createSchemaFromAdapter(schema, false, true);
}

const module = Object.assign(Object.create(DatabaseModule.prototype), {
  _activeAdapter: adapter,
});
const functions = {
  findMany: module.findMany.bind(module),
  rawQuery: module.rawQuery.bind(module),
};
const server = new GrpcServer('0');
await server.createNewServer();
await server.addService(
  `${dist}/database.proto`,
  'database.DatabaseProvider',
  functions,
  true,
);
server.start();
console.log(`port ${server.url.split(':')[1]}`);

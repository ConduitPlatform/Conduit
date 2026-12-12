import {
  ConduitGrpcSdk,
  ConduitModel,
  ConduitModelField,
} from '@conduitplatform/grpc-sdk';
import {
  createRiseDetector,
  parseRefreshIntervalMs,
  SchemaRefresher,
  startPeriodicTrigger,
} from '../utils/schemaRefresh.js';

type TransportUpdateHandler = (typeName: string, typeFields: ConduitModel) => void;

// Limitations & Optimizations:
// - Schema types are not removed from requestedTypes upon deregistration of the routes referencing them

export class TypeRegistry {
  private static instance: TypeRegistry;
  private static transportUpdateHandlers: Map<string, TransportUpdateHandler> = new Map();
  private readonly schemaTypes: Map<string, { fields: ConduitModel; hash: string }> =
    new Map();
  private readonly requestedTypes: Set<string> = new Set();
  private dbAvailable = false;
  // The database does not publish its system schemas one by one, so an upgrade is
  // noticed by the database coming back up (see waitForDatabase), by its payload-free
  // `database:schemas:ready` event (a rolling update never takes the peer down), and by
  // a slow periodic refresh that repairs whatever both missed
  private readonly refresher = new SchemaRefresher({
    refresh: () => this.fetchSchemas(),
    onError: (error, attempt, final) =>
      ConduitGrpcSdk.Logger.error(
        `TypeRegistry: refreshing schema types failed (attempt ${attempt}${
          final ? ', giving up' : ''
        }): ${(error as Error)?.message ?? error}`,
      ),
    debounceMs: 2000,
    retryDelaysMs: [1000, 3000],
  });

  private constructor(private readonly grpcSdk: ConduitGrpcSdk) {
    this.waitForDatabase().catch(error => ConduitGrpcSdk.Logger.error(error));
    this.grpcSdk.bus!.subscribe('database:create:schema', async syncSchema => {
      const schema = JSON.parse(syncSchema);
      this.setType(schema.name, schema.compiledFields, schema.fieldHash);
    });
    this.grpcSdk.bus!.subscribe('database:delete:schema', async schemaName => {
      this.schemaTypes.delete(schemaName);
    });
    this.grpcSdk.bus!.subscribe('database:schemas:ready', async () => {
      this.refresher.trigger();
    });
    // process-lifetime singleton, like the bus subscriptions; the timer is unref'd
    startPeriodicTrigger(
      parseRefreshIntervalMs(process.env.SCHEMA_TYPES_REFRESH_INTERVAL_MS),
      () => this.refresher.trigger(),
    );
  }

  /**
   * Prevents a race condition caused by schema registration events being emitted before Database is available
   * through gRPC as the module only goes "Serving" after recovering all of its db-registered schemas.
   * */
  async waitForDatabase() {
    this.grpcSdk
      .waitForExistence('database')
      .then(() => {
        this.dbAvailable = true;
        this.grpcSdk
          .database!.getSchemas()
          .then(schemas => {
            schemas.forEach(schema => {
              this.removeHiddenFields(schema.fields);
              this.schemaTypes.set(schema.name, {
                fields: schema.fields,
                hash: schema.fieldHash,
              }); // gRPC fields = compiledFields
            });
          })
          .catch(error => {
            ConduitGrpcSdk.Logger.error(error);
            // a failed first load is retried (debounced, a few attempts) like any refresh
            this.refresher.trigger();
          });
        // a database restart (or upgrade) may have changed schemas without telling us
        const rose = createRiseDetector();
        this.grpcSdk.watchPeer(
          'database',
          serving => {
            if (rose(serving)) this.refresher.trigger();
          },
          { edge: 'both', syncInitialState: false },
        );
      })
      .catch(error => ConduitGrpcSdk.Logger.error(error));
  }

  private async fetchSchemas() {
    // before the database is first seen the initial load is what fetches
    if (!this.dbAvailable) return;
    const schemas = await this.grpcSdk.database!.getSchemas();
    // a changed hash updates the type and notifies the transports; unchanged ones are skipped
    schemas.forEach(schema => this.setType(schema.name, schema.fields, schema.fieldHash));
  }

  setType(schemaName: string, schemaFields: ConduitModel, fieldHash: string) {
    const typeUpdate = this.schemaTypes.get(schemaName)?.hash !== fieldHash;
    if (!typeUpdate) return;
    this.removeHiddenFields(schemaFields);
    this.schemaTypes.set(schemaName, { fields: schemaFields, hash: fieldHash });
    if (this.requestedTypes.has(schemaName)) {
      TypeRegistry.transportUpdateHandlers.forEach(handler => {
        handler(schemaName, schemaFields);
      });
    }
  }

  getType(typeName: string) {
    this.requestedTypes.add(typeName);
    return this.schemaTypes.get(typeName)?.fields;
  }

  static getInstance(
    grpcSdk?: ConduitGrpcSdk,
    transport?: { name: string; updateHandler: TransportUpdateHandler },
  ): TypeRegistry {
    if (!TypeRegistry.instance) {
      if (!grpcSdk) throw new Error('No grpc-sdk instance provided!');
      if (!transport) throw new Error('No transport object provided!');
      TypeRegistry.instance = new TypeRegistry(grpcSdk);
    }
    if (transport) {
      TypeRegistry.transportUpdateHandlers.set(transport.name, transport.updateHandler);
    }
    return TypeRegistry.instance;
  }

  static removeTransport(name: string) {
    TypeRegistry.transportUpdateHandlers.delete(name);
  }

  private removeHiddenFields(schemaFields: ConduitModel) {
    Object.keys(schemaFields).forEach(field => {
      const targetObject: ConduitModelField | null = Array.isArray(schemaFields[field])
        ? (schemaFields[field] as ConduitModelField[])[0]
        : typeof schemaFields[field] === 'object'
          ? (schemaFields[field] as ConduitModelField)
          : null;
      if (!targetObject) return;
      if (targetObject.select !== false) {
        this.removeHiddenFields(targetObject as ConduitModel);
      } else {
        delete schemaFields[field];
      }
    });
  }
}

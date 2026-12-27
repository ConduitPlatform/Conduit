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
  private _loaded = false;
  // The database does not publish its system schemas one by one. An upgrade is noticed
  // when the database comes back up, on `database:schemas:ready` (a rolling update never
  // takes the peer down), and by a slow periodic refresh for whatever both missed.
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
        this.fetchSchemas().catch(error => {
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
    if (!this.dbAvailable) return;
    const schemas = await this.grpcSdk.database!.getSchemas();
    this._loaded = true;
    // setType skips unchanged hashes, gRPC fields = compiledFields
    schemas.forEach(schema => this.setType(schema.name, schema.fields, schema.fieldHash));
  }

  setType(schemaName: string, schemaFields: ConduitModel, fieldHash: string) {
    const current = this.schemaTypes.get(schemaName);
    if (current && current.hash === fieldHash) return;
    this.removeHiddenFields(schemaFields);
    this.schemaTypes.set(schemaName, { fields: schemaFields, hash: fieldHash });
    if (this.requestedTypes.has(schemaName)) {
      TypeRegistry.transportUpdateHandlers.forEach(handler => {
        handler(schemaName, schemaFields);
      });
    }
  }

  /** Whether the types of the database were read: until then, any type can be missing. */
  get loaded() {
    return this._loaded;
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
      const definition = schemaFields[field];
      const targetObject = (Array.isArray(definition) ? definition[0] : definition) as
        ConduitModelField | string | null;
      if (!targetObject || typeof targetObject !== 'object') return;
      // lists can declare it on their items
      const item = Array.isArray(targetObject.type) ? targetObject.type[0] : undefined;
      if (
        targetObject.select === false ||
        (item as ConduitModelField | undefined)?.select === false
      ) {
        delete schemaFields[field];
        return;
      }
      if (Object.keys(targetObject).length === 0) return;
      const isGroup = targetObject.type && typeof targetObject.type === 'object';
      this.removeHiddenFields(targetObject as ConduitModel);
      // a group without visible fields, also when `required` or a description is left
      if (Object.keys(targetObject).length === 0 || (isGroup && !targetObject.type)) {
        delete schemaFields[field];
      }
    });
  }
}

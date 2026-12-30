import { ConduitGrpcSdk, ConduitSchema, Indexable } from '@conduitplatform/grpc-sdk';
import { DatabaseRoutes } from '../../routes/index.js';
import { sortAndConstructRoutes } from './utils.js';
import { DatabaseAdapter } from '../../adapters/DatabaseAdapter.js';
import { MongooseSchema } from '../../adapters/mongoose-adapter/MongooseSchema.js';
import { SequelizeSchema } from '../../adapters/sequelize-adapter/SequelizeSchema.js';
import { CmsHandlers } from '../../handlers/cms/crud.handler.js';
import { ParsedQuery } from '../../interfaces/index.js';
import { isNil } from 'lodash-es';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';

export class SchemaController {
  private router: DatabaseRoutes;

  constructor(
    private readonly grpcSdk: ConduitGrpcSdk,
    private readonly database: DatabaseAdapter<MongooseSchema | SequelizeSchema>,
  ) {
    this.loadExistingSchemas();
    this.initializeState();
  }

  initializeState() {
    this.grpcSdk.bus?.subscribe('database:customSchema:create', () => {
      this.refreshRoutes();
    });
  }

  setRouter(router: DatabaseRoutes) {
    this.router = router;
    this.refreshRoutes();
  }

  refreshRoutes() {
    if (!this.router) {
      return;
    }
    this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findMany(
        { 'modelOptions.conduit.cms.enabled': true },
        { readPreference: 'primary' },
      )
      .then(r => {
        if (r) {
          const routeSchemas: Indexable = {};
          r.forEach((schema: ConduitSchema) => {
            if (typeof schema.modelOptions === 'string') {
              (schema as any).modelOptions = JSON.parse(schema.modelOptions);
            }
            if (
              schema.name !== '_DeclaredSchemas' &&
              (schema.modelOptions.conduit?.cms.crudOperations ||
                isNil(schema.modelOptions.conduit?.cms.crudOperations))
            ) {
              routeSchemas[schema.name] = schema;
            }
          });
          this._registerRoutes(routeSchemas);
          this.router!.requestRefresh();
        } else {
          ConduitGrpcSdk.Logger.error('Something went wrong while loading custom schema');
          ConduitGrpcSdk.Logger.error('No schemas emitted');
        }
      })
      .catch((err: Error) => {
        ConduitGrpcSdk.Logger.error('Something went wrong while loading custom schema');
        ConduitGrpcSdk.Logger.error(err);
      });
  }

  async createSchema(
    schema: ConduitSchema,
    operation: 'create' | 'update' = 'create',
    imported: boolean = false,
    beforeStore?: () => Promise<unknown>,
    /** An update keeps the columns that the schema no longer has. */
    keepColumns: boolean = false,
  ): Promise<ConduitSchema> {
    if (this.database.schemaInSystemSchemas(schema.name)) {
      throw new ModuleError(errors.SCHEMA_SYSTEM_PROTECTED);
    }
    schema.ownerModule = 'database';
    const createdSchema = await this.database
      .createSchemaFromAdapter(
        schema,
        imported,
        operation === 'update',
        false,
        true,
        beforeStore,
      )
      .catch(err => {
        ConduitGrpcSdk.Logger.error(`Failed to ${operation} custom schema`);
        ConduitGrpcSdk.Logger.error(err);
        throw err;
      });
    if (schema.modelOptions.conduit?.authorization?.enabled) {
      if (this.grpcSdk.isAvailable('authorization')) {
        // The schema is saved either way, so the request does not wait for or fail on
        // authorization: a failed definition is retried in the background (the retry
        // registers every authorization-enabled schema).
        this.database.defineAuthorizationResource(schema.name).catch(err => {
          ConduitGrpcSdk.Logger.warn(
            `Failed to define authorization resource for ${schema.name}, retrying in the background: ${(err as Error)?.message}`,
          );
          this.database.invalidateAuthorizationDefinitions();
          void this.database.requestAuthorizationDefinitions();
        });
      } else {
        ConduitGrpcSdk.Logger.error(
          'Authorization service is not available, skipping resource definition',
        );
        // registered with the next authorization up-edge
        this.database.invalidateAuthorizationDefinitions();
      }
    }
    if (operation === 'create') {
      this.grpcSdk.bus?.publish(
        'database:customSchema:create',
        createdSchema.originalSchema.name,
      );
    } else {
      const { name } = createdSchema.originalSchema;
      if (!keepColumns) await this.database.syncSchema(name);
      // the tables of introspected schemas are left as they are
      else if (!createdSchema.originalSchema.modelOptions.conduit?.noSync) {
        await this.database.migrateSchema(name);
      }
      this.grpcSdk.bus?.publish(
        'database:customSchema:update',
        createdSchema.originalSchema.name,
      );
    }

    this.refreshRoutes();
    return createdSchema.originalSchema;
  }

  /** Registers the CRUD routes again, on this replica and on the others. */
  refreshAllRoutes() {
    this.grpcSdk.bus?.publish('database:customSchema:create', '');
    this.refreshRoutes();
  }

  private async loadExistingSchemas() {
    if (!this.router) {
      return;
    }
    this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findMany(
        { 'modelOptions.conduit.cms.enabled': true },
        { readPreference: 'primary' },
      )
      .then(r => {
        let promise = new Promise(resolve => {
          resolve('ok');
        });
        if (r) {
          r.forEach((r: ConduitSchema) => {
            if (typeof r.modelOptions === 'string') {
              (r as any).modelOptions = JSON.parse(r.modelOptions);
            }
            const schema = new ConduitSchema(
              r.name,
              r.fields,
              r.modelOptions,
              r.collectionName,
            );
            promise = promise.then(() => {
              return this.database.createSchemaFromAdapter(schema);
            });
          });
          promise.then(() => {
            const routeSchemas: Indexable = {};
            r.forEach((schema: ConduitSchema) => {
              if (schema.modelOptions.conduit?.cms?.crudOperations) {
                routeSchemas[schema.name] = schema;
              }
            });
            this._registerRoutes(routeSchemas);
            this.router!.requestRefresh();
          });
        }
      })
      .catch((err: Error) => {
        ConduitGrpcSdk.Logger.error('Something went wrong when loading schema for cms');
        ConduitGrpcSdk.Logger.error(err);
      });
  }

  private _registerRoutes(schemas: ParsedQuery) {
    const handlers = new CmsHandlers(this.grpcSdk, this.database);
    this.router!.addRoutes(
      sortAndConstructRoutes(schemas, handlers, {
        registered: this.database.registeredSchemas.values(),
        getCollectionName: schema =>
          this.database.getCollectionName(schema as ConduitSchema),
      }),
    );
  }
}

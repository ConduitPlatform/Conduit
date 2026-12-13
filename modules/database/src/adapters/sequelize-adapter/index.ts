import { ModelStatic, QueryTypes, Sequelize, Transaction } from 'sequelize';
import {
  ConduitGrpcSdk,
  ConduitModel,
  ConduitSchema,
  Indexable,
  ModelOptionsIndexes,
  PostgresIndexType,
  RawSQLQuery,
  UntypedArray,
  VectorCapabilities,
  VectorIndexDefinition,
  VectorSearchInput,
  VectorSearchResult,
} from '@conduitplatform/grpc-sdk';
import { SequelizeAuto } from 'sequelize-auto';
import { DatabaseAdapter } from '../DatabaseAdapter.js';
import {
  DatabaseTransaction,
  TransactionSupport,
} from '../../transactions/DatabaseTransaction.js';
import { SequelizeSchema } from './SequelizeSchema.js';
import {
  checkIfPostgresOptions,
  compileSchema,
  resolveRelatedSchemas,
  tableFetch,
} from './utils/index.js';
import { createSequelize } from './utils/sqlite.js';
import { sqlIntroSchemaConverter } from '../../introspection/sequelize/utils.js';
import {
  ConduitDatabaseSchema,
  introspectedSchemaCmsOptionsDefaults,
} from '../../interfaces/index.js';
import { sqlSchemaConverter } from './sql-adapter/SqlSchemaConverter.js';
import { pgSchemaConverter } from './postgres-adapter/PgSchemaConverter.js';
import { isEqual, isNil } from 'lodash-es';
import {
  assertVectorSearchAccess,
  bindVectorIndexToField,
  completeVectorSearch,
  declaredVectorIndexes,
  fromPostgresVectorIndex,
  mergeVectorIndexes,
  pgVectorOperator,
  planPostgresVectorIndexCreate,
  planPostgresVectorSearch,
  postgresIndexMethodSql,
  postgresVectorCapabilities,
  parsePostgresVectorIndexDef,
  resolveVectorFieldFromSchema,
  sqlFallbackVectorCapabilities,
  assertPostgresVectorIndexDropTarget,
  type PostgresCatalogIndex,
} from '../utils/index.js';
import {
  assertUniqueIndexPrivilege,
  bindDeclaredIndexesToLive,
  canonicalizeDeclaredIndexFields,
  collectSchemaIndexFields,
  ensureIndexName,
  findLiveIndex,
  indexNameCollection,
  inferSqlIndexType,
  isIndexAlreadyExistsError,
  isIndexKeySpecsConflictError,
  isPostgresIndexType,
  liveIndexFromSql,
  liveNameConflictAllowsReuse,
  overlayDeclaredOnLive,
  normalizeIndexTypes,
  removeIndexFromSchemaFields,
  sqlDeclaredIndexFieldName,
  sqlDialectAllowsIndexType,
  sqlEngineIndexFields,
  sqlIndexFieldNormalizer,
  sqlIndexUnsupportedReason,
  toMutableIndexes,
  validateIndexFields,
} from '../utils/indexes.js';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../../errors.js';
import { isStaleSchemaSync } from '../../utils/schemaPublishing.js';
import { isDeadlockError, retryOnConcurrentDdl } from '../../utils/concurrentDdl.js';
import { detectColumnDrift, LiveColumn, ModelColumn } from './utils/schemaDrift.js';
import {
  DedupeDialect,
  dropRedundantUniqueSql,
  generatedUniqueName,
  MysqlStatisticsRow,
  mysqlIndexDefinition,
  postgresIndexDefinition,
  selectRedundantUniques,
  UniqueIndexInfo,
} from './utils/uniqueDedupe.js';
import {
  buildMysqlModify,
  buildPostgresAlter,
  classifyUniqueAddError,
  MysqlColumnInfo,
  renderStringType,
  selectRelaxations,
  selectWidening,
} from './utils/columnAlter.js';

const sqlSchemaName = process.env.SQL_SCHEMA ?? 'public';

const ddlSleep = (ms: number) =>
  new Promise<void>(resolve => {
    setTimeout(resolve, ms).unref();
  });

export abstract class SequelizeAdapter extends DatabaseAdapter<SequelizeSchema> {
  connectionUri: string;
  sequelize!: Sequelize;
  readonly SUPPORTED_DIALECTS = ['postgres', 'mysql', 'sqlite', 'mariadb'];

  constructor(connectionUri: string) {
    super();
    this.connectionUri = connectionUri;
  }

  async createView(
    modelName: string,
    viewName: string,
    joinedSchemas: string[],
    query: any,
  ): Promise<void> {
    if (!this.models[modelName]) {
      throw new ModuleError({
        ...errors.SCHEMA_NOT_FOUND,
        message: `Model ${modelName} not found`,
      });
    }
    const existingView = this.views[viewName];
    const isQueryEqual = isEqual(existingView?.viewQuery, query);
    if (existingView && isQueryEqual) {
      return;
    }

    const model = this.models[modelName];
    const newSchema = JSON.parse(JSON.stringify(model.schema));
    newSchema.name = viewName;
    newSchema.collectionName = viewName;

    if (existingView && !isQueryEqual) {
      await this.deleteView(viewName, true);
    }
    const viewModel = new SequelizeSchema(
      this.grpcSdk,
      this.sequelize,
      newSchema,
      model.originalSchema,
      this,
      model.extractedRelations,
      model.objectPaths,
      true,
      query,
    );
    const dialect = this.sequelize.getDialect();
    const queryViewName = dialect === 'postgres' ? `"${viewName}"` : viewName;
    const viewQuery =
      dialect !== 'sqlite'
        ? `CREATE OR REPLACE VIEW ${queryViewName} AS ${query.sqlQuery}`
        : `CREATE VIEW IF NOT EXISTS" ${queryViewName} AS ${query.sqlQuery}`;
    await this.sequelize.query(viewQuery).catch(err => {
      if (
        err.name !== 'SequelizeUniqueConstraintError' &&
        (err.name !== 'SequelizeDatabaseError' || !err.message.includes('already exists'))
      ) {
        throw err;
      }
    });
    this.views[viewName] = viewModel;
    const foundView = await this.models['Views'].findOne({ name: viewName });
    if (isNil(foundView)) {
      await this.models['Views']
        .create({
          name: viewName,
          originalSchema: modelName,
          joinedSchemas: [...new Set(joinedSchemas.concat(modelName))],
          query,
          lastAccessedAt: new Date(),
        })
        .catch(err => {
          if (err.name !== 'SequelizeUniqueConstraintError') {
            throw err;
          }
        });
    }
  }

  async guaranteeView(viewName: string) {
    const view = await this.models['Views'].findOne({
      name: viewName,
    });
    if (!view) {
      throw new ModuleError(errors.VIEW_NOT_FOUND);
    }
    await this.createView(view.originalSchema, view.name, view.joinedSchemas, view.query);
    return this.views[viewName];
  }

  async deleteView(viewName: string, instanceSync = false): Promise<void> {
    if (this.views[viewName]) {
      await this.sequelize.query(`DROP VIEW IF EXISTS "${viewName}"`);
    }
    await this.models['Views'].deleteOne({ name: viewName });
    delete this.views[viewName];
    this.forgetViewAccess(viewName);
    if (!instanceSync) {
      this.publishViewDeletion(viewName);
    }
  }

  async retrieveForeignSchemas(): Promise<void> {
    const declaredSchemas = await this.getSchemaModel('_DeclaredSchema').model.findMany(
      {},
    );
    const tableNames: string[] = await tableFetch(this.sequelize, sqlSchemaName);
    const declaredSchemaTableName =
      this.models['_DeclaredSchema'].originalSchema.collectionName;
    for (const table of tableNames) {
      if (table === declaredSchemaTableName) continue;
      if (table.startsWith('_cnd_')) continue;
      const tableInDeclaredSchemas = declaredSchemas.some(
        (declaredSchema: ConduitSchema) => {
          if (declaredSchema.collectionName && declaredSchema.collectionName !== '') {
            return declaredSchema.collectionName === table;
          } else {
            return declaredSchema.name === table;
          }
        },
      );
      if (!tableInDeclaredSchemas) {
        this.foreignSchemaCollections.add(table);
      }
    }
  }

  async introspectDatabase(): Promise<ConduitSchema[]> {
    const options = {
      directory: '',
      additional: {
        timestamps: true,
      },
      singularize: true,
      useDefine: true,
      closeConnectionAutomatically: false,
      schema: sqlSchemaName,
    };
    const introspectedSchemas: ConduitSchema[] = [];
    const declaredSchemas = await this.getSchemaModel('_DeclaredSchema').model.findMany(
      {},
    );
    // Wipe Pending Schemas
    await this.getSchemaModel('_PendingSchemas').model.deleteMany({});
    // Update Collection Names and Find Introspectable Schemas
    const importedSchemas: string[] = [];
    declaredSchemas.forEach((schema: ConduitSchema) => {
      if (schema.modelOptions.conduit!.imported) {
        importedSchemas.push(schema.collectionName);
      }
    });
    const introspectableSchemas = Array.from(this.foreignSchemaCollections).concat(
      importedSchemas,
    );
    // Process Schemas
    const auto = new SequelizeAuto(this.sequelize, '', '', {
      ...options,
      tables: introspectableSchemas,
    });
    const data = await auto.run();
    const tables = Object.fromEntries(
      Object.entries(data.tables).filter(([key]) =>
        introspectableSchemas.includes(key.replace(`${sqlSchemaName}.`, '')),
      ),
    );
    for (const tableName of Object.keys(tables)) {
      const table = tables[tableName];
      const originalName = tableName.split('.')[1];
      const schema = await this.introspectSchema(table, originalName);
      introspectedSchemas.push(schema);
      ConduitGrpcSdk.Logger.log(`Introspected schema ${originalName}`);
    }
    return introspectedSchemas;
  }

  async introspectSchema(table: Indexable, originalName: string): Promise<ConduitSchema> {
    sqlIntroSchemaConverter(table);
    const schema = new ConduitSchema(originalName, table as ConduitModel, {
      timestamps: true,
      conduit: {
        noSync: true,
        permissions: {
          extendable: false,
          canCreate: false,
          canModify: 'Nothing',
          canDelete: false,
        },
        cms: introspectedSchemaCmsOptionsDefaults,
      },
    });
    schema.ownerModule = 'database';

    return schema;
  }

  /**
   * Another replica creating the same table, column or index at the same moment fails
   * one of the two DDL statements (Postgres/MySQL do not make `CREATE TABLE IF NOT
   * EXISTS` or `ADD COLUMN` atomic against each other). `sync` is idempotent: it looks
   * at what exists and adds what is missing, so running it again after the peer
   * finished is the correct answer to that failure.
   */
  private ddlRetrying<T>(schemaName: string, task: () => Promise<T>): Promise<T> {
    return retryOnConcurrentDdl(task, {
      sleep: ddlSleep,
      onRetry: (error, attempt) =>
        ConduitGrpcSdk.Logger.warn(
          `Concurrent DDL on ${schemaName} (attempt ${attempt}): ${(error as Error).message}; retrying`,
        ),
    });
  }

  protected async ensureSchemaStorage(schemaName: string): Promise<void> {
    const model = this.models[schemaName];
    if (!model || model.originalSchema.modelOptions.conduit?.noSync) return;
    await this.ddlRetrying(schemaName, () => model.sync());
  }

  getCollectionName(schema: ConduitSchema) {
    return schema.collectionName && schema.collectionName !== ''
      ? schema.collectionName
      : schema.name;
  }

  protected async _createSchemaFromAdapter(
    schema: ConduitDatabaseSchema,
    saveToDb: boolean = true,
    isInstanceSync: boolean = false,
  ): Promise<SequelizeSchema> {
    for (const [key, value] of Object.entries(this.views)) {
      if (value.originalSchema.name === schema.name) {
        await this.deleteView(key);
      }
    }
    const compiledSchema = compileSchema(
      schema,
      this.registeredSchemas,
      this.sequelize.models,
    );
    const dialect = this.sequelize.getDialect();
    const collectionName = this.getCollectionName(schema);
    const schemaFields = collectSchemaIndexFields(schema);
    const normalizeFields = sqlIndexFieldNormalizer(schemaFields);
    const live = isInstanceSync
      ? []
      : await this.listLiveIndexesForCollection(collectionName);
    if (!isInstanceSync && schema.modelOptions.indexes?.length) {
      schema.modelOptions.indexes = bindDeclaredIndexesToLive(
        schema.modelOptions.indexes,
        live,
        collectionName,
        normalizeFields,
      );
      compiledSchema.modelOptions.indexes = schema.modelOptions.indexes;
    }
    const [newSchema, objectPaths, extractedRelations] =
      dialect === 'postgres'
        ? pgSchemaConverter(compiledSchema)
        : sqlSchemaConverter(compiledSchema, dialect as 'mysql' | 'mariadb' | 'sqlite');
    if (!isInstanceSync && newSchema.modelOptions.indexes?.length) {
      newSchema.modelOptions.indexes = bindDeclaredIndexesToLive(
        newSchema.modelOptions.indexes,
        live,
        collectionName,
        normalizeFields,
      );
    }
    const relatedSchemas: {
      [key: string]: SequelizeSchema | SequelizeSchema[];
    } = {};
    this.models[schema.name] = new SequelizeSchema(
      this.grpcSdk,
      this.sequelize,
      newSchema,
      schema,
      this,
      relatedSchemas,
      objectPaths,
    );
    Object.assign(
      relatedSchemas,
      await resolveRelatedSchemas(schema, extractedRelations, this.models),
    );
    this.models[schema.name].bindExtractedRelations();

    try {
      const noSync =
        this.models[schema.name].originalSchema.modelOptions.conduit!.noSync ||
        isInstanceSync;
      // do not sync extracted schemas
      if (isNil(noSync) || !noSync) {
        await this.ddlRetrying(schema.name, () => this.models[schema.name].sync());
      } else {
        this.models[schema.name].synced = true;
      }
      // do not store extracted schemas to db
      if (saveToDb && !isInstanceSync) {
        await this.compareAndStoreMigratedSchema(schema);
        await this.saveSchemaToDatabase(schema);
      }
    } finally {
      this.snapshotRegisteredSchema(schema);
    }
    await this.applyDeclaredVectorIndexes(schema.name, isInstanceSync);
    return this.models[schema.name];
  }

  async deleteSchema(
    schemaName: string,
    deleteData: boolean,
    callerModule: string = 'database',
    instanceSync = false,
  ): Promise<string> {
    return this.runSchemaExclusive(schemaName, () =>
      this._deleteSchema(schemaName, deleteData, callerModule, instanceSync),
    );
  }

  private async _deleteSchema(
    schemaName: string,
    deleteData: boolean,
    callerModule: string = 'database',
    instanceSync = false,
  ): Promise<string> {
    // A delete announced by another instance that lost a race against a re-creation
    // (the schema is declared again) must not remove the model.
    if (
      instanceSync &&
      isStaleSchemaSync('delete', await this.isSchemaDeclared(schemaName))
    ) {
      return 'Instance synchronized!';
    }
    if (!this.models?.[schemaName]) throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    if (instanceSync) {
      delete this.models[schemaName];
      delete this.sequelize.models[schemaName];
      // forgotten like on the instance that deleted it: a re-creation is a new schema
      this.registeredSchemas.delete(schemaName);
      return 'Instance synchronized!';
    }
    if (this.models[schemaName].originalSchema.ownerModule !== callerModule) {
      throw new ModuleError(errors.SCHEMA_NOT_OWNED);
    }
    if (deleteData) {
      await this.models[schemaName].model.drop();
    }
    const model = await this.models['_DeclaredSchema'].findOne(
      JSON.stringify({ name: schemaName }),
    );
    if (model) {
      await this.models['_DeclaredSchema']
        .deleteOne(JSON.stringify({ name: schemaName }))
        .catch((e: Error) => {
          throw new ModuleError(errors.SCHEMA_OPERATION_FAILED, e.message);
        });
      ConduitGrpcSdk.Metrics?.decrement('registered_schemas_total', 1, {
        imported: String(!!model.modelOptions.conduit?.imported),
      });
    }
    delete this.models[schemaName];
    delete this.sequelize.models[schemaName];
    this.registeredSchemas.delete(schemaName);
    this.grpcSdk.bus!.publish('database:delete:schema', schemaName);
    return 'Schema deleted!';
  }

  getSchemaModel(schemaName: string): { model: SequelizeSchema } {
    if (this.models && this.models[schemaName]) {
      return { model: this.models[schemaName] };
    } else if (this.views && this.views[schemaName]) {
      return { model: this.views[schemaName] };
    }
    throw new ModuleError({
      ...errors.SCHEMA_NOT_FOUND,
      message: `Schema ${schemaName} not defined yet`,
    });
  }

  getDatabaseType(): string {
    const type = this.sequelize.getDialect();
    if (type === 'postgres') {
      return 'PostgreSQL'; // TODO: clean up
    }
    return type;
  }

  generateId(): string {
    return crypto.randomUUID();
  }

  async getTransactionSupport(): Promise<TransactionSupport> {
    return { supported: true };
  }

  async beginTransaction(): Promise<DatabaseTransaction<Transaction>> {
    // The type only matters to SQLite, where it takes the write lock up front.
    const t = await this.sequelize.transaction({ type: Transaction.TYPES.IMMEDIATE });
    return new DatabaseTransaction(t);
  }

  async commitTransaction(transaction: DatabaseTransaction): Promise<Error[]> {
    try {
      await (transaction.native as Transaction).commit();
    } catch (e) {
      transaction.discardAfterCommit();
      throw e;
    }
    return transaction.runAfterCommit();
  }

  async rollbackTransaction(transaction: DatabaseTransaction): Promise<void> {
    transaction.discardAfterCommit();
    const t = transaction.native as Transaction;
    if (!(t as unknown as { finished?: string }).finished) await t.rollback();
  }

  async createIndexes(
    schemaName: string,
    indexes: readonly ModelOptionsIndexes[],
    callerModule: string,
    options?: { privileged?: boolean },
  ): Promise<string> {
    if (!this.models[schemaName]) throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    const collectionName = this.models[schemaName].originalSchema.collectionName;
    const schemaFields = collectSchemaIndexFields(this.models[schemaName].originalSchema);
    const normalizeFields = sqlIndexFieldNormalizer(schemaFields);
    const live = await this.listLiveIndexesForCollection(collectionName);
    const prepared = bindDeclaredIndexesToLive(
      this.checkAndConvertIndexes(schemaName, indexes, callerModule, options?.privileged),
      live,
      collectionName,
      normalizeFields,
    );
    const queryInterface = this.sequelize.getQueryInterface();
    const applied: ModelOptionsIndexes[] = [];
    let failure: unknown;
    for (const index of prepared) {
      const existing = findLiveIndex(live, index, normalizeFields);
      if (existing) {
        applied.push(index);
        continue;
      }
      try {
        // "already exists" is handled below; only a deadlock with a peer is retried
        await retryOnConcurrentDdl(
          () =>
            queryInterface.addIndex(collectionName, {
              fields: sqlEngineIndexFields(index, schemaFields),
              ...index.options,
            }),
          { sleep: ddlSleep, isRetryable: isDeadlockError },
        );
        applied.push(index);
        live.push(index);
      } catch (e) {
        if (isIndexAlreadyExistsError(e)) {
          const relisted = await this.listLiveIndexesForCollection(collectionName);
          if (liveNameConflictAllowsReuse(index, relisted, normalizeFields)) {
            applied.push(index);
            live.splice(0, live.length, ...relisted);
            continue;
          }
          const match = findLiveIndex(relisted, index, normalizeFields);
          if (match) {
            applied.push(
              bindDeclaredIndexesToLive(
                [index],
                relisted,
                collectionName,
                normalizeFields,
              )[0],
            );
            live.splice(0, live.length, ...relisted);
            continue;
          }
          failure = e;
          break;
        }
        if (isIndexKeySpecsConflictError(e)) {
          const relisted = await this.listLiveIndexesForCollection(collectionName);
          const match = findLiveIndex(relisted, index, normalizeFields);
          if (match) {
            applied.push(
              bindDeclaredIndexesToLive(
                [index],
                relisted,
                collectionName,
                normalizeFields,
              )[0],
            );
            live.splice(0, live.length, ...relisted);
            continue;
          }
        }
        failure = e;
        break;
      }
    }
    if (!failure || applied.length > 0) {
      await this.persistIndexesAndPublish({
        schemaName,
        originalSchema: this.models[schemaName].originalSchema,
        applied,
      });
    }
    if (failure) {
      throw new ModuleError({
        ...errors.INDEX_OPERATION_FAILED,
        message: 'Unsuccessful index creation',
      });
    }
    return 'Indexes created!';
  }

  private async listLiveIndexesForCollection(
    collectionName: string,
  ): Promise<ModelOptionsIndexes[]> {
    try {
      const result = (await this.sequelize
        .getQueryInterface()
        .showIndex(collectionName)) as UntypedArray;
      return result.map(liveIndexFromSql);
    } catch {
      return [];
    }
  }

  async getIndexes(schemaName: string): Promise<ModelOptionsIndexes[]> {
    if (!this.models[schemaName]) throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    const collectionName = this.models[schemaName].originalSchema.collectionName;
    const queryInterface = this.sequelize.getQueryInterface();
    const result = (await queryInterface.showIndex(collectionName)) as UntypedArray;
    const dialect = this.sequelize.getDialect();
    const originalSchema = this.models[schemaName].originalSchema;
    const schemaFields = collectSchemaIndexFields(originalSchema);
    const declared = originalSchema.modelOptions.indexes;
    return result.map(row => {
      const engineFields = (row.fields ?? []).map((field: unknown) =>
        typeof field === 'string' ? field : (field as { attribute?: string }).attribute,
      );
      const fields = engineFields.map((field: string) =>
        sqlDeclaredIndexFieldName(field, schemaFields),
      );
      const name = row.name as string;
      return overlayDeclaredOnLive(
        {
          name,
          fields,
          types: inferSqlIndexType(row, dialect),
          options: { name, unique: !!row.unique },
          ...(row.primary ? { primary: true } : {}),
        },
        declared,
      );
    });
  }

  async deleteIndexes(schemaName: string, indexNames: string[]): Promise<string> {
    if (!this.models[schemaName]) throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    const collectionName = this.models[schemaName].originalSchema.collectionName;
    const queryInterface = this.sequelize.getQueryInterface();
    const dropped: string[] = [];
    let failure: unknown;
    for (const name of indexNames) {
      try {
        await queryInterface.removeIndex(collectionName, name);
        dropped.push(name);
      } catch (e) {
        failure = e;
        break;
      }
    }
    const original = this.models[schemaName].originalSchema;
    for (const name of dropped) {
      removeIndexFromSchemaFields(original, name);
    }
    if (!failure || dropped.length > 0) {
      await this.persistIndexesAndPublish({
        schemaName,
        originalSchema: original,
        droppedNames: dropped,
      });
    }
    if (failure) {
      throw new ModuleError({
        ...errors.INDEX_OPERATION_FAILED,
        message: 'Unsuccessful index creation',
      });
    }
    return 'Indexes deleted';
  }

  async getVectorCapabilities(schemaName?: string): Promise<VectorCapabilities> {
    if (this.sequelize.getDialect() !== 'postgres') {
      return sqlFallbackVectorCapabilities(this.sequelize.getDialect());
    }
    try {
      await this.sequelize.query("SELECT 'vector'::regtype");
      return postgresVectorCapabilities({ pgvectorAvailable: true });
    } catch (err) {
      return postgresVectorCapabilities({
        pgvectorAvailable: false,
        error: (err as Error).message,
        schemaName,
      });
    }
  }

  async createVectorIndex(
    schemaName: string,
    index: VectorIndexDefinition,
  ): Promise<string> {
    this.ensurePostgresVectorSupport(schemaName);
    const schema = this.models[schemaName].originalSchema;
    const field = (schema.compiledFields?.[index.field] ??
      schema.fields?.[index.field]) as unknown;
    const tableName = this.getPhysicalTableName(schemaName);
    const bound = bindVectorIndexToField({
      provider: 'postgres',
      index,
      field,
      physicalTableName: tableName,
    });
    const existing = await this.findPostgresCatalogIndex(bound.name!);
    const method = postgresIndexMethodSql(bound.method);
    const operator = pgVectorOperator(bound.similarity);
    const withOptions =
      method === 'ivfflat'
        ? this.renderWithOptions({ lists: bound.options?.ivfflat?.lists })
        : this.renderWithOptions({
            m: bound.options?.hnsw?.m,
            ef_construction: bound.options?.hnsw?.efConstruction,
          });
    const plan = planPostgresVectorIndexCreate({
      indexName: bound.name!,
      tableName,
      field: bound.field,
      method,
      operator,
      withOptions,
      existing,
      quoteIdentifier: identifier => this.quoteIdentifier(identifier),
    });
    if (plan.action === 'reuse') return 'Vector index created!';
    await this.sequelize.query(plan.sql);
    return 'Vector index created!';
  }

  async getVectorIndexes(schemaName: string): Promise<VectorIndexDefinition[]> {
    this.ensurePostgresVectorSupport(schemaName);
    const tableName = this.getPhysicalTableName(schemaName);
    const rows = await this.listPostgresCatalogIndexes(tableName);
    const schema = this.models[schemaName]?.originalSchema;
    const schemaFields = (schema?.compiledFields ?? schema?.fields) as
      Record<string, unknown> | undefined;
    const declared = declaredVectorIndexes(schema ?? {});
    return rows
      .filter(row => /USING (hnsw|ivfflat)/i.test(row.indexdef))
      .map(row => {
        const parsed = parsePostgresVectorIndexDef(row.indexdef);
        const field = resolveVectorFieldFromSchema(schemaFields, parsed.field);
        const matchingDeclared = declared.find(
          item => item.name === row.indexname || item.field === parsed.field,
        );
        return fromPostgresVectorIndex(
          row.indexname,
          row.indexdef,
          field,
          matchingDeclared,
        );
      });
  }

  async deleteVectorIndex(schemaName: string, indexName: string): Promise<string> {
    this.ensurePostgresVectorSupport(schemaName);
    const tableName = this.getPhysicalTableName(schemaName);
    const existing = await this.findPostgresCatalogIndex(indexName);
    assertPostgresVectorIndexDropTarget({
      indexName,
      tableName,
      existing,
    });
    await this.sequelize.query(`DROP INDEX ${this.quoteIdentifier(indexName)}`);
    return 'Vector index deleted';
  }

  async vectorSearch(request: VectorSearchInput): Promise<VectorSearchResult[]> {
    this.ensurePostgresVectorSupport(request.schemaName);
    const schema = this.models[request.schemaName];
    const schemaFields = (schema.originalSchema.compiledFields ??
      schema.originalSchema.fields) as Record<string, unknown>;
    const field = resolveVectorFieldFromSchema(schemaFields, request.field);
    if (!field) {
      throw new ModuleError({
        ...errors.VECTOR_FIELD_INVALID,
        message: 'Requested field is not a vector',
      });
    }
    if (request.vector.length !== field.dimensions) {
      throw new ModuleError({
        ...errors.VECTOR_DIMENSIONS_INVALID,
        message: `Vector dimensions mismatch: expected ${field.dimensions}`,
      });
    }
    assertVectorSearchAccess({
      authzEnabled: !!schema.authzEnabled,
      userId: request.userId,
      scope: request.scope,
      adminOperator: request.adminOperator,
    });
    const liveIndexes = await this.getVectorIndexes(request.schemaName);
    const planned = planPostgresVectorSearch({
      request,
      indexes: mergeVectorIndexes(
        declaredVectorIndexes(schema.originalSchema),
        liveIndexes,
      ),
      schemaFields,
      tableName: this.getPhysicalTableName(request.schemaName),
      similarity: field.similarity,
      renderer: {
        quoteIdentifier: identifier => this.quoteIdentifier(identifier),
        escape: value => this.sequelize.escape(value as string | number),
      },
    });
    return completeVectorSearch({
      emptyResult: planned.emptyResult,
      limit: planned.limits.limit,
      authzEnabled: !!schema.authzEnabled,
      adminOperator: request.adminOperator,
      provider: 'postgres',
      metric: field.similarity,
      fetchCandidates: async () => {
        const rows = await this.sequelize.query(planned.sql);
        return (rows[0] as Indexable[]) ?? [];
      },
      lookupAuthorizedIds: ids =>
        schema.lookupAuthorizedCandidateIds('read', ids, request.userId, request.scope),
    });
  }

  async execRawQuery(schemaName: string, rawQuery: RawSQLQuery) {
    return await this.sequelize
      .query(rawQuery.query, rawQuery.options)
      .catch((e: Error) => {
        throw new ModuleError(errors.DATABASE_OPERATION_FAILED, e.message);
      });
  }

  /**
   * Destructive sync (`alter: true`: drops columns the model does not define, re-types
   * columns, resets defaults). Only for a schema a user has just edited through the
   * admin API, where removing or retyping a field is the intent.
   */
  async syncSchema(name: string) {
    await this.ddlRetrying(name, () => this.models[name].model.sync({ alter: true }));
  }

  /**
   * Non-destructive sync for schemas owned by modules, which are migrated by every
   * start of every replica: during a rolling update an older version must not drop or
   * re-type what a newer one added. Adds missing columns and declared indexes (and
   * unique constraints on existing columns), drops NOT NULL from columns the schema
   * no longer requires, widens string columns, leaves everything else alone and warns
   * about columns whose definition differs from the model. Emits no DDL when the
   * table is up to date. Only the additive sync itself can fail this call; the passes
   * after it are best effort (an old table that cannot be tidied must not stop a
   * module from starting).
   */
  async migrateSchema(name: string) {
    const schema = this.models[name];
    if (!schema) throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    if (schema.isView) return;
    await this.ddlRetrying(name, () => schema.sync());
    try {
      const models = [schema.model];
      for (const value of Object.values(schema.extractedRelations)) {
        if (!Array.isArray(value)) continue;
        const junction =
          this.sequelize.models[`${schema.model.name}_${value[0].originalSchema.name}`];
        if (junction) models.push(junction);
      }
      for (const model of models) await this.tidyTable(name, model);
    } catch (e) {
      ConduitGrpcSdk.Logger.warn(
        `Could not verify tables of schema "${name}" after migration: ${(e as Error).message}`,
      );
    }
  }

  /** Each pass is independent: one failing does not skip the others. */
  private async tidyTable(schemaName: string, model: ModelStatic<any>) {
    const table = model.getTableName();
    const tableName = typeof table === 'string' ? table : table.tableName;
    let live: Record<string, any>;
    try {
      live = (await this.sequelize.getQueryInterface().describeTable(table)) as Record<
        string,
        any
      >;
    } catch (e) {
      ConduitGrpcSdk.Logger.warn(
        `Could not inspect table ${tableName} of schema "${schemaName}": ${(e as Error).message}`,
      );
      return;
    }
    const passes: [string, () => Promise<unknown>][] = [
      ['relax NOT NULL on', () => this.relaxNotNullColumns(model, live)],
      ['widen string columns of', () => this.widenStringColumns(model, live)],
      ['add unique constraints to', () => this.ensureUniqueColumns(model, live)],
      ['check columns of', () => this.warnOnColumnDrift(model, live)],
    ];
    for (const [what, pass] of passes) {
      try {
        await pass();
      } catch (e) {
        ConduitGrpcSdk.Logger.warn(
          `Could not ${what} table ${tableName} of schema "${schemaName}": ${(e as Error).message}`,
        );
      }
    }
  }

  /** The Sequelize model's columns by database column name, not Conduit schema fields. */
  private modelColumns(model: ModelStatic<any>): Record<string, ModelColumn> {
    const wanted: Record<string, ModelColumn> = {};
    for (const attribute of Object.values(model.getAttributes()) as any[]) {
      let sqlType: string | undefined;
      try {
        sqlType = attribute.type?.toSql?.();
      } catch {
        sqlType = undefined;
      }
      wanted[attribute.field] = {
        sqlType,
        allowNull: attribute.allowNull !== false && !attribute.primaryKey,
        primaryKey: !!attribute.primaryKey,
      };
    }
    return wanted;
  }

  private readonly reportedOnce = new Set<string>();

  /** True the first time per process for `key`: startup passes run on every replica start. */
  private firstTime(key: string) {
    if (this.reportedOnce.has(key)) return false;
    this.reportedOnce.add(key);
    return true;
  }

  private async mysqlColumnInfo(
    tableName: string,
    column: string,
  ): Promise<MysqlColumnInfo | undefined> {
    const rows = (await this.sequelize.query(
      `SELECT COLUMN_TYPE AS columnType, CHARACTER_SET_NAME AS characterSet,
              COLLATION_NAME AS collation, COLUMN_DEFAULT AS defaultValue, EXTRA AS extra,
              COLUMN_COMMENT AS comment, IS_NULLABLE AS nullable
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :tableName AND COLUMN_NAME = :column`,
      { replacements: { tableName, column }, type: QueryTypes.SELECT },
    )) as any[];
    if (rows.length === 0) return undefined;
    const row = rows[0];
    return { ...row, nullable: String(row.nullable).toUpperCase() === 'YES' };
  }

  /**
   * Drops NOT NULL from columns whose field was removed from the schema or is no longer
   * required. Safe in a rolling update because an older version that still requires the
   * column keeps sending values (still valid), and one that does not know it any more
   * would otherwise fail every insert. Never adds NOT NULL, never touches primary keys,
   * never drops a column.
   */
  private async relaxNotNullColumns(model: ModelStatic<any>, live: Record<string, any>) {
    const dialect = this.sequelize.getDialect();
    const table = model.getTableName();
    const tableName = typeof table === 'string' ? table : table.tableName;
    const liveState: Record<string, { allowNull: boolean; primaryKey: boolean }> = {};
    for (const [column, info] of Object.entries(live)) {
      liveState[column] = { allowNull: !!info.allowNull, primaryKey: !!info.primaryKey };
    }
    const relaxations = selectRelaxations(liveState, this.modelColumns(model));
    if (relaxations.length === 0) return;
    if (dialect === 'sqlite') {
      for (const { column } of relaxations) {
        if (this.firstTime(`relax-sqlite.${tableName}.${column}`)) {
          ConduitGrpcSdk.Logger.warn(
            `Column ${tableName}.${column} is NOT NULL but the schema no longer requires it; SQLite cannot relax it automatically, so inserts that omit it will fail until the table is migrated manually.`,
          );
        }
      }
      return;
    }
    const queryInterface = this.sequelize.getQueryInterface() as any;
    const quotedTable = (queryInterface as any).queryGenerator.quoteTable(
      table,
    ) as string;
    for (const { column, reason } of relaxations) {
      const label = `${tableName}.${column}`;
      try {
        let sql: string;
        if (dialect === 'postgres') {
          sql = buildPostgresAlter(
            quotedTable,
            queryInterface.queryGenerator.quoteIdentifier(column),
            {
              dropNotNull: true,
            },
          );
        } else {
          const info = await this.mysqlColumnInfo(tableName, column);
          if (!info || info.nullable) continue;
          const built = buildMysqlModify(
            dialect as 'mysql' | 'mariadb',
            quotedTable,
            column,
            info,
            { nullable: true },
            v => this.sequelize.escape(v),
          );
          if ('skip' in built) {
            if (this.firstTime(`relax-skip.${label}`)) {
              ConduitGrpcSdk.Logger.warn(
                `Column ${label} is NOT NULL but the schema no longer requires it; not relaxed automatically (${built.skip}).`,
              );
            }
            continue;
          }
          sql = built.sql;
        }
        await this.sequelize.query(sql);
        live[column].allowNull = true;
        if (this.firstTime(`relax.${label}`)) {
          ConduitGrpcSdk.Logger.log(
            reason === 'removed'
              ? `Column ${label} is no longer in the schema: it was kept, NOT NULL was relaxed so inserts keep working, and it can be dropped manually.`
              : `Column ${label} is no longer required by the schema: NOT NULL was relaxed.`,
          );
        }
      } catch (e) {
        if (this.firstTime(`relax-fail.${label}`)) {
          ConduitGrpcSdk.Logger.warn(
            `Could not relax NOT NULL on ${label}: ${(e as Error).message}`,
          );
        }
      }
    }
  }

  /**
   * Applies VARCHAR(n) -> VARCHAR(m > n) and VARCHAR -> TEXT. Like relaxing NOT NULL
   * this cannot break an older version that is still running: it only ever writes
   * values that fit the narrower type. May rebuild the table on MySQL/MariaDB.
   */
  private async widenStringColumns(model: ModelStatic<any>, live: Record<string, any>) {
    const dialect = this.sequelize.getDialect();
    if (dialect === 'sqlite') return;
    const table = model.getTableName();
    const tableName = typeof table === 'string' ? table : table.tableName;
    const queryInterface = this.sequelize.getQueryInterface() as any;
    const quotedTable = (queryInterface as any).queryGenerator.quoteTable(
      table,
    ) as string;
    const wanted = this.modelColumns(model);
    let indexedColumns: Set<string> | undefined;
    for (const [column, info] of Object.entries(live)) {
      if (!wanted[column] || wanted[column].primaryKey || info.primaryKey) continue;
      const target = selectWidening(String(info.type), wanted[column].sqlType);
      if (!target) continue;
      const label = `${tableName}.${column}`;
      try {
        let sql: string;
        if (dialect === 'postgres') {
          sql = buildPostgresAlter(
            quotedTable,
            queryInterface.queryGenerator.quoteIdentifier(column),
            {
              type: target,
            },
          );
        } else {
          if (target.kind === 'text') {
            indexedColumns ??= await this.mysqlIndexedColumns(tableName);
            if (indexedColumns.has(column)) {
              if (this.firstTime(`widen-skip.${label}`)) {
                ConduitGrpcSdk.Logger.warn(
                  `Column ${label} could be widened to TEXT but is part of an index or foreign key, which TEXT cannot back without a prefix length; migrate it manually if the change is intended.`,
                );
              }
              continue;
            }
          }
          const colInfo = await this.mysqlColumnInfo(tableName, column);
          if (!colInfo) continue;
          const built = buildMysqlModify(
            dialect as 'mysql' | 'mariadb',
            quotedTable,
            column,
            colInfo,
            { type: target },
            v => this.sequelize.escape(v),
          );
          if ('skip' in built) {
            if (this.firstTime(`widen-skip.${label}`)) {
              ConduitGrpcSdk.Logger.warn(
                `Column ${label} could be widened but was not changed automatically (${built.skip}).`,
              );
            }
            continue;
          }
          sql = built.sql;
        }
        await this.sequelize.query(sql);
        const from = info.type;
        info.type = renderStringType(target);
        if (this.firstTime(`widen.${label}`)) {
          ConduitGrpcSdk.Logger.log(
            `Widened column ${label} from ${from} to ${info.type} to match its schema.`,
          );
        }
      } catch (e) {
        if (this.firstTime(`widen-fail.${label}`)) {
          ConduitGrpcSdk.Logger.warn(
            `Could not widen column ${label}: ${(e as Error).message}`,
          );
        }
      }
    }
  }

  private async mysqlIndexedColumns(tableName: string) {
    const rows = (await this.sequelize.query(
      `SELECT DISTINCT COLUMN_NAME AS columnName FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :tableName`,
      { replacements: { tableName }, type: QueryTypes.SELECT },
    )) as any[];
    return new Set<string>(rows.map(r => r.columnName));
  }

  private async ensureUniqueColumns(
    model: ModelStatic<any>,
    liveColumns: Record<string, any>,
  ) {
    const table = model.getTableName();
    const tableName = typeof table === 'string' ? table : table.tableName;
    const dialect = this.sequelize.getDialect();
    const queryInterface = this.sequelize.getQueryInterface();
    // Matched by column list, never by name: the constraint may be hand-made, or carry
    // the name an older version generated.
    const covered = new Set<string>();
    for (const index of (await queryInterface.showIndex(table)) as UntypedArray) {
      const fields = (index.fields ?? []).map((f: any) => f.attribute ?? f);
      if (index.unique && !index.primary && fields.length === 1) covered.add(fields[0]);
    }
    for (const attribute of Object.values(model.getAttributes()) as any[]) {
      const column = attribute.field;
      if (attribute.unique !== true || attribute.primaryKey) continue;
      if (!liveColumns[column] || covered.has(column)) continue;
      try {
        await queryInterface.addConstraint(table, {
          fields: [column],
          type: 'unique',
          name: generatedUniqueName(dialect as DedupeDialect, tableName, column),
        });
        ConduitGrpcSdk.Logger.log(`Added unique constraint on ${tableName}.${column}`);
      } catch (e) {
        const failure = classifyUniqueAddError(e);
        // Another replica added it first.
        if (failure === 'exists') continue;
        if (!this.firstTime(`unique.${tableName}.${column}`)) continue;
        ConduitGrpcSdk.Logger.warn(
          failure === 'duplicates'
            ? `Could not add unique constraint on ${tableName}.${column}: the column holds duplicate values. Remove them to enforce uniqueness.`
            : `Could not add unique constraint on ${tableName}.${column}: ${(e as Error).message}`,
        );
      }
    }
  }

  private async warnOnColumnDrift(
    model: ModelStatic<any>,
    liveColumns: Record<string, any>,
  ) {
    const table = model.getTableName();
    const tableName = typeof table === 'string' ? table : table.tableName;
    const live: Record<string, LiveColumn> = {};
    for (const [column, info] of Object.entries(liveColumns)) {
      live[column] = {
        type: String(info.type),
        allowNull: !!info.allowNull,
        primaryKey: !!info.primaryKey,
      };
    }
    for (const drift of detectColumnDrift(live, this.modelColumns(model))) {
      if (!this.firstTime(`drift.${tableName}.${drift.column}.${drift.kind}`)) continue;
      ConduitGrpcSdk.Logger.warn(
        drift.kind === 'extra'
          ? `Column ${tableName}.${drift.column} (${drift.database}) exists in the database but not in the schema. It is kept: columns are never dropped automatically.`
          : `Column ${tableName}.${drift.column} differs from its schema definition (${drift.kind}: database has ${drift.database}, schema has ${drift.model}). ` +
              'Only NOT NULL relaxation and string widening are applied automatically; migrate the column manually if the change is intended.',
      );
    }
  }

  /**
   * Finds (and with `apply` drops) redundant unique constraints/indexes on the tables
   * of registered schemas, see `selectRedundantUniques`. Postgres, MySQL and MariaDB
   * only. Returns `table.name` labels.
   */
  async dedupeUniqueConstraints(
    apply: boolean,
  ): Promise<{ redundant: string[]; dropped: string[]; failed: string[] }> {
    const dialect = this.sequelize.getDialect();
    const result = {
      redundant: [] as string[],
      dropped: [] as string[],
      failed: [] as string[],
    };
    if (dialect !== 'postgres' && dialect !== 'mysql' && dialect !== 'mariadb') {
      return result;
    }
    const tables = new Map<string, string | undefined>();
    const protectedNames = new Set<string>();
    for (const model of Object.values(this.sequelize.models)) {
      const table = model.getTableName();
      const tableName = typeof table === 'string' ? table : table.tableName;
      tables.set(tableName, typeof table === 'string' ? undefined : table.schema);
      for (const index of (model as any).options?.indexes ?? []) {
        if (index.name) protectedNames.add(index.name);
      }
      for (const key of Object.keys((model as any).uniqueKeys ?? {})) {
        protectedNames.add(key);
      }
    }
    if (tables.size === 0) return result;
    const names = [...tables.keys()];
    const infos =
      dialect === 'postgres'
        ? await this.listPostgresUniques(names, sqlSchemaName)
        : await this.listMysqlUniques(names);
    const redundant = selectRedundantUniques(infos, protectedNames, dialect);
    result.redundant = redundant.map(r => `${r.table}.${r.name}`);
    if (!apply) return result;
    for (const entry of redundant) {
      const label = `${entry.table}.${entry.name}`;
      try {
        await this.sequelize.query(
          dropRedundantUniqueSql(
            dialect,
            entry,
            dialect === 'postgres'
              ? (tables.get(entry.table) ?? sqlSchemaName)
              : undefined,
          ),
        );
        result.dropped.push(label);
        ConduitGrpcSdk.Logger.log(
          `Dropped redundant unique ${label} (same columns as ${entry.keptName})`,
        );
      } catch (e) {
        result.failed.push(label);
        ConduitGrpcSdk.Logger.warn(
          `Could not drop redundant unique ${label}: ${(e as Error).message}`,
        );
      }
    }
    return result;
  }

  private async listPostgresUniques(
    tables: string[],
    schemaName: string,
  ): Promise<UniqueIndexInfo[]> {
    // Plain (non-partial, non-expression) unique btree indexes with their columns in
    // index order, whether a UNIQUE constraint owns them and whether a foreign key
    // depends on them.
    const rows = await this.sequelize.query(
      `SELECT t.relname AS "table", i.relname AS "name",
              ix.indisprimary AS "primary",
              EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.oid AND c.contype IN ('u','p') AND c.conrelid = t.oid) AS "isConstraint",
              EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.oid AND c.contype = 'f') AS "backsForeignKey",
              ARRAY(SELECT a.attname::text FROM unnest(ix.indkey::int2[]) WITH ORDINALITY k(attnum, ord)
                    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum ORDER BY k.ord) AS "columns",
              pg_get_indexdef(i.oid) AS "indexDef",
              (SELECT bool_or(c.condeferrable) FROM pg_constraint c WHERE c.conindid = i.oid AND c.conrelid = t.oid AND c.contype = 'u') AS "deferrable",
              (SELECT bool_or(c.condeferred) FROM pg_constraint c WHERE c.conindid = i.oid AND c.conrelid = t.oid AND c.contype = 'u') AS "deferred"
       FROM pg_index ix
       JOIN pg_class i ON i.oid = ix.indexrelid
       JOIN pg_class t ON t.oid = ix.indrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       JOIN pg_am am ON am.oid = i.relam
       WHERE ix.indisunique AND ix.indpred IS NULL AND ix.indexprs IS NULL
         AND am.amname = 'btree' AND ix.indnkeyatts = ix.indnatts
         AND n.nspname = :schemaName AND t.relname IN (:tables)`,
      { replacements: { schemaName, tables }, type: QueryTypes.SELECT },
    );
    return (rows as any[]).map(r => ({
      table: r.table,
      name: r.name,
      columns: r.columns,
      primary: r.primary,
      isConstraint: r.isConstraint,
      backsForeignKey: r.backsForeignKey,
      definition: postgresIndexDefinition(r.indexDef, r.deferrable, r.deferred),
    }));
  }

  private async listMysqlUniques(tables: string[]): Promise<UniqueIndexInfo[]> {
    // `SELECT *`: IS_VISIBLE exists on MySQL 8 only, IGNORED on recent MariaDB only.
    const rows = await this.sequelize.query(
      `SELECT * FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND NON_UNIQUE = 0 AND TABLE_NAME IN (:tables)
       ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
      { replacements: { tables }, type: QueryTypes.SELECT },
    );
    const byIndex = new Map<
      string,
      { info: UniqueIndexInfo; rows: MysqlStatisticsRow[]; unusable?: boolean }
    >();
    for (const r of rows as any[]) {
      const key = `${r.TABLE_NAME}/${r.INDEX_NAME}`;
      let entry = byIndex.get(key);
      if (!entry) {
        entry = {
          info: {
            table: r.TABLE_NAME,
            name: r.INDEX_NAME,
            columns: [],
            primary: r.INDEX_NAME === 'PRIMARY',
            isConstraint: false,
            backsForeignKey: false,
            definition: '',
          },
          rows: [],
        };
        byIndex.set(key, entry);
      }
      // Prefix and functional indexes are not comparable by column list.
      if (r.SUB_PART !== null || r.COLUMN_NAME === null) entry.unusable = true;
      else entry.info.columns.push(r.COLUMN_NAME);
      entry.rows.push({
        columnName: r.COLUMN_NAME,
        collation: r.COLLATION,
        subPart: r.SUB_PART,
        indexType: r.INDEX_TYPE,
        visible: r.IS_VISIBLE,
        ignored: r.IGNORED,
      });
    }
    return [...byIndex.values()]
      .filter(e => !e.unusable)
      .map(e => ({ ...e.info, definition: mysqlIndexDefinition(e.rows) }));
  }

  protected connect() {
    this.sequelize = createSequelize(this.connectionUri);
  }

  protected async ensureConnected() {
    let error;
    ConduitGrpcSdk.Logger.log('Connecting to database...');
    for (let i = 0; i < this.maxConnTimeoutMs / 200; i++) {
      try {
        await this.sequelize.authenticate();
        if (!this.SUPPORTED_DIALECTS.includes(this.sequelize.getDialect())) {
          console.error(`Unsupported dialect: ${this.sequelize.getDialect()}`);
          process.exit(1);
        }
        ConduitGrpcSdk.Logger.log('Sequelize connection established successfully');
        return;
      } catch (err: any) {
        error = err;
        if (error.original.code !== 'ECONNREFUSED') break;
        await ConduitGrpcSdk.Sleep(200);
      }
    }
    if (error) {
      ConduitGrpcSdk.Logger.error('Unable to connect to the database: ', error);
      throw new Error();
    }
  }

  protected abstract hasLegacyCollections(): Promise<boolean>;

  private ensurePostgresVectorSupport(schemaName: string) {
    if (this.sequelize.getDialect() !== 'postgres') {
      throw new ModuleError({
        ...errors.VECTOR_UNSUPPORTED,
        message: `${this.sequelize.getDialect()} does not support vector search`,
      });
    }
    if (!this.models[schemaName]) {
      throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    }
  }

  private async listPostgresCatalogIndexes(
    tableName?: string,
  ): Promise<PostgresCatalogIndex[]> {
    const tableFilter = tableName
      ? ` AND tablename = ${this.sequelize.escape(tableName)}`
      : '';
    const rows = await this.sequelize.query(
      `SELECT indexname, tablename, indexdef FROM pg_indexes WHERE schemaname = current_schema()${tableFilter}`,
    );
    return ((rows[0] as PostgresCatalogIndex[]) ?? []).map(row => ({
      indexname: row.indexname,
      tablename: row.tablename,
      indexdef: row.indexdef,
    }));
  }

  private async findPostgresCatalogIndex(
    indexName: string,
  ): Promise<PostgresCatalogIndex | undefined> {
    const rows = await this.sequelize.query(
      `SELECT indexname, tablename, indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = ${this.sequelize.escape(
        indexName,
      )}`,
    );
    return ((rows[0] as PostgresCatalogIndex[]) ?? [])[0];
  }

  private getPhysicalTableName(schemaName: string) {
    return this.models[schemaName].originalSchema.collectionName || `cnd_${schemaName}`;
  }

  private quoteIdentifier(identifier: string) {
    return `"${identifier.replace(/"/g, '""')}"`;
  }

  private renderWithOptions(options: Record<string, number | undefined>) {
    const entries = Object.entries(options).filter((entry): entry is [string, number] =>
      Number.isFinite(entry[1]),
    );
    if (!entries.length) return '';
    return ` WITH (${entries.map(([key, value]) => `${key} = ${value}`).join(', ')})`;
  }

  private checkAndConvertIndexes(
    schemaName: string,
    indexes: readonly ModelOptionsIndexes[],
    callerModule: string,
    privileged?: boolean,
  ): ModelOptionsIndexes[] {
    const schema = this.models[schemaName].originalSchema;
    const dialect = this.sequelize.getDialect();
    const collectionName = indexNameCollection(schema);
    const schemaFields = collectSchemaIndexFields(schema);
    const prepared: ModelOptionsIndexes[] = [];
    for (const raw of toMutableIndexes(indexes)) {
      const index = ensureIndexName(
        canonicalizeDeclaredIndexFields(raw, schemaFields),
        collectionName,
      );
      validateIndexFields(schema, index);
      const unsupported = sqlIndexUnsupportedReason(
        dialect,
        index,
        {
          ...(schema.fields as Record<string, unknown>),
          ...(schema.compiledFields as Record<string, unknown>),
        },
        { timestamps: schema.modelOptions?.timestamps },
      );
      if (unsupported) {
        throw new ModuleError({
          ...errors.INDEX_DEFINITION_INVALID,
          message: unsupported,
        });
      }
      if (index.types) {
        const types = normalizeIndexTypes(index.types, index.fields.length) ?? [];
        if (types.some(type => !sqlDialectAllowsIndexType(dialect, type))) {
          throw new ModuleError({
            ...errors.INDEX_DEFINITION_INVALID,
            message: `Invalid index type for ${dialect}`,
          });
        }
        const first = types[0];
        const using =
          types.length === 1 && isPostgresIndexType(first)
            ? first
            : PostgresIndexType.BTREE;
        index.options = {
          ...(index.options ?? {}),
          using,
        };
      }
      if (index.options) {
        if (!checkIfPostgresOptions(index.options)) {
          throw new ModuleError({
            ...errors.INDEX_DEFINITION_INVALID,
            message: `Invalid index options for ${dialect}`,
          });
        }
        assertUniqueIndexPrivilege({
          unique: index.options.unique === true,
          schemaOwner: schema.ownerModule,
          callerModule,
          privileged,
        });
      }
      prepared.push(index);
    }
    return prepared;
  }
}

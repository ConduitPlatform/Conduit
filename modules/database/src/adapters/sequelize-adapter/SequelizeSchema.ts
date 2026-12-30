import {
  FindAttributeOptions,
  FindOptions,
  Model,
  ModelAttributeColumnOptions,
  ModelStatic,
  Op,
  Order,
  OrderItem,
  QueryTypes,
  Sequelize,
  Transaction,
  WhereOptions,
} from 'sequelize';
import {
  ConduitDatabaseSchema,
  MultiDocQuery,
  ParsedQuery,
  Query,
  SchemaAdapter,
  SingleDocQuery,
} from '../../interfaces/index.js';
import {
  extractRelations,
  getTransactionAndParsedQuery,
  sqlTypesProcess,
} from './utils/index.js';
import { SequelizeAdapter } from './index.js';
import { DatabaseTransaction } from '../../transactions/DatabaseTransaction.js';
import { ConduitGrpcSdk, Indexable } from '@conduitplatform/grpc-sdk';
import { parseQuery, parseCreateRelations } from './parser/index.js';
import { isNil } from 'lodash-es';
import { processCreateQuery, unwrap } from './utils/pathUtils.js';
import {
  addRelatedIds,
  createWithPopulation,
  extractRelationsModification,
  includeRelations,
  omitUnchangedLists,
  parseQueryFilter,
  unpopulatedArrayRelations,
} from './utils/query.js';
import { ModuleError } from '@conduitplatform/module-tools';
import { DOCUMENT_NOT_MODIFIABLE, errors } from '../../errors.js';
import type { ResponseCollector } from '../utils/responseSize.js';
import {
  changesHiddenValues,
  isHiddenPath,
  keepHiddenValues,
} from '../../utils/hiddenFields.js';

const incrementDbQueries = () =>
  ConduitGrpcSdk.Metrics?.increment('database_queries_total');

export class SequelizeSchema extends SchemaAdapter<ModelStatic<any>> {
  model: ModelStatic<any>;
  //todo rename
  declare fieldHash: string;
  excludedFields: string[];
  synced: boolean;
  readonly idField;
  readonly objectDotPaths: string[];
  readonly objectDotPathMapping: { [key: string]: string } = {};

  constructor(
    grpcSdk: ConduitGrpcSdk,
    readonly sequelize: Sequelize,
    readonly schema: Indexable,
    readonly originalSchema: ConduitDatabaseSchema,
    readonly adapter: SequelizeAdapter,
    readonly extractedRelations: {
      [key: string]: SequelizeSchema | SequelizeSchema[];
    },
    readonly objectPaths: {
      [key: string]: { parentKey: string; childKey: string };
    },
    readonly isView: boolean = false,
    readonly viewQuery?: Indexable,
  ) {
    super(grpcSdk, adapter, isView);
    if (viewQuery) {
      this.viewQuery = viewQuery;
    }
    this.excludedFields = [];
    this.idField = sqlTypesProcess(
      sequelize,
      originalSchema,
      schema,
      this.excludedFields,
    );
    incrementDbQueries();
    this.model = sequelize.define(schema.collectionName, schema.fields, {
      ...schema.modelOptions,
      freezeTableName: true,
      hooks: this.schema.modelOptions
        ? {
            beforeCreate: doc => {
              const date = new Date();
              doc.createdAt = date;
              doc.updatedAt = date;
            },
            beforeBulkCreate: docs => {
              const date = new Date();
              docs.forEach(doc => {
                doc.createdAt = date;
                doc.updatedAt = date;
              });
            },
          }
        : undefined,
    });
    this.objectDotPaths = [];
    for (const concatenatedKey of Object.keys(objectPaths)) {
      const { parentKey, childKey } = objectPaths[concatenatedKey];
      this.objectDotPaths.push(`${parentKey}.${childKey}`);
      this.objectDotPathMapping[concatenatedKey] = `${parentKey}.${childKey}`;
    }
    if (Object.keys(extractedRelations).length > 0) {
      this.bindExtractedRelations();
    }
  }

  bindExtractedRelations() {
    for (const relation in this.extractedRelations) {
      if (
        Array.isArray(this.extractedRelations[relation]) &&
        (this.extractedRelations[relation] as SequelizeSchema[])[0] === undefined
      ) {
        this.extractedRelations[relation] = [this];
      } else if (
        !Array.isArray(this.extractedRelations[relation]) &&
        this.extractedRelations[relation] === undefined
      ) {
        this.extractedRelations[relation] = this;
      }
    }
    extractRelations(
      this.originalSchema.name,
      this.originalSchema,
      this.model,
      this.extractedRelations,
      this.isView,
    );
  }

  private nativeTransaction(options?: {
    transaction?: DatabaseTransaction;
  }): Transaction | undefined {
    return options?.transaction?.native as Transaction | undefined;
  }

  /**
   * The lock for the first read of a row that is updated next. With a plain read, a
   * concurrent change in between is lost, or fails the update (MariaDB since 11.6).
   */
  private updateLock(t: Transaction) {
    switch (this.sequelize.getDialect()) {
      case 'sqlite':
        return undefined;
      case 'postgres':
        return t.LOCK.NO_KEY_UPDATE;
      default:
        return t.LOCK.UPDATE;
    }
  }

  async findByIdAndUpdate(
    id: string,
    query: SingleDocQuery,
    options?: {
      userId?: string;
      scope?: string;
      populate?: string[];
      transaction?: DatabaseTransaction;
      keepHidden?: boolean;
    },
    predicate?: WhereOptions,
  ): Promise<any> {
    // Before the transaction: this can create the view of the user, which needs one too,
    // and SQLite has a single one at a time.
    const authorized = await this.getAuthorizedQuery(
      'edit',
      { _id: id },
      false,
      options?.userId,
      options?.scope,
      options?.transaction,
    );
    if (!authorized) throw new ModuleError(DOCUMENT_NOT_MODIFIABLE);
    const parsedId = authorized._id;
    const { t, transactionProvided, ...parsed } = await getTransactionAndParsedQuery(
      this.nativeTransaction(options),
      query,
      this.sequelize,
    );
    let { parsedQuery } = parsed;
    // Every path ends in one commit (or one rollback) when this function owns t.
    try {
      if (predicate) {
        // Check (and lock, where the dialect supports it) the row before anything
        // is written, so a stale predicate leaves no partial $push behind.
        const matching = await this.model.findOne({
          where: { [Op.and]: [{ _id: parsedId }, predicate] },
          transaction: t,
          lock: this.updateLock(t),
        });
        if (!matching) throw new ModuleError(errors.DOCUMENT_NOT_FOUND);
      }
      const parentDoc = await this.model.findByPk(parsedId, {
        nest: true,
        transaction: t,
        lock: this.updateLock(t),
      });
      if (!parentDoc) {
        if (!transactionProvided) await t.rollback();
        return parentDoc;
      }
      const fields = this.originalSchema.compiledFields;
      if (options?.keepHidden && changesHiddenValues(parsedQuery, fields)) {
        const stored = parentDoc.toJSON();
        unwrap(stored, this.objectPaths);
        parsedQuery = keepHiddenValues(parsedQuery, stored, fields, true);
      }
      if (parsedQuery.hasOwnProperty('$inc')) {
        const inc = parsedQuery['$inc'];
        for (const key in inc) {
          if (!inc.hasOwnProperty(key)) continue;
          if (this.extractedRelations[key]) {
            throw new ModuleError({
              ...errors.DOCUMENT_UPDATE_INVALID,
              message: `Cannot increment relation: ${key}`,
            });
          }
          if (inc[key] > 0) {
            parsedQuery[key] = Sequelize.literal(`${key} + ${inc[key]}`);
          } else {
            parsedQuery[key] = Sequelize.literal(`${key} - ${Math.abs(inc[key])}`);
          }
        }
        delete parsedQuery['$inc'];
      }

      // The row is already checked and locked when a predicate was given, and a
      // $push may touch the fields it filters on, so the UPDATE then skips it.
      const updatePredicate = parsedQuery.hasOwnProperty('$push') ? undefined : predicate;
      if (parsedQuery.hasOwnProperty('$push')) {
        const push = parsedQuery['$push'];
        for (const key in push) {
          if (this.extractedRelations[key]) {
            if (!Array.isArray(this.extractedRelations[key])) {
              throw new ModuleError({
                ...errors.DOCUMENT_UPDATE_INVALID,
                message: `Cannot push in non-array field: ${key}`,
              });
            }
            const association = this.model.associations[key] as any;
            if (!association)
              throw new ModuleError({
                ...errors.DOCUMENT_UPDATE_INVALID,
                message: `Cannot push in field: ${key}`,
              });
            await parentDoc[association.accessors.add](push[key]['$each'] ?? push[key], {
              transaction: t,
            });
            continue;
          }
          if (push[key]['$each']) {
            parentDoc[key] = [...(parentDoc[key] ?? []), ...push[key]['$each']];
          } else {
            parentDoc[key] = [...(parentDoc[key] ?? []), push[key]];
          }
        }
        await parentDoc.save({ transaction: t });
        delete parsedQuery['$push'];
      }

      if (Object.keys(parsedQuery).length > 0) {
        // process the update query after special conditions have been handled.
        processCreateQuery(parsedQuery, this.objectPaths);
        incrementDbQueries();
        const relationObjects = extractRelationsModification(this, parsedQuery);
        await omitUnchangedLists(this, parentDoc, relationObjects, t);
        const [affected] = await this.model.update(
          { ...parsedQuery },
          {
            where: updatePredicate
              ? { [Op.and]: [{ _id: parsedId }, updatePredicate] }
              : { _id: parsedId },
            transaction: t,
          },
        );
        // MySQL/MariaDB report 0 changed rows when the values are identical. The row
        // was already matched and locked by the predicate check above, so zero changed
        // rows there can only mean a no-op update, which is a success. Other dialects
        // report matched rows, so zero there means the predicate no longer holds.
        if (
          updatePredicate &&
          affected === 0 &&
          !['mysql', 'mariadb'].includes(this.sequelize.getDialect())
        ) {
          throw new ModuleError(errors.DOCUMENT_NOT_FOUND);
        }
        incrementDbQueries();
        const doc = await this.model.findByPk(parsedId, { nest: true, transaction: t });
        await createWithPopulation(this, doc, relationObjects, t);
      }

      if (!transactionProvided) await t.commit();
      // what a read returns: without unselected fields, and relations under their names
      return await this.findOne(
        { _id: parsedId },
        { populate: options?.populate, transaction: options?.transaction },
      );
    } catch (e) {
      if (!transactionProvided && !(t as any).finished) {
        await t.rollback();
      }
      throw e;
    }
  }

  async create(
    query: SingleDocQuery,
    options?: {
      scope?: string;
      userId?: string;
      transaction?: DatabaseTransaction;
    },
  ) {
    await this.createPermissionCheck(options?.userId, options?.scope);
    const parsedQuery: ParsedQuery = this.parseStringToQuery(query);
    incrementDbQueries();
    processCreateQuery(parsedQuery, this.objectPaths);
    const relationObjects = extractRelationsModification(this, parsedQuery);
    let t: Transaction | undefined = this.nativeTransaction(options);
    const transactionProvided = t !== undefined;
    if (!transactionProvided) {
      t = await this.sequelize.transaction({ type: Transaction.TYPES.IMMEDIATE });
    }
    const obj = await this.model
      .create(parsedQuery, {
        transaction: t,
      })
      .then(doc => createWithPopulation(this, doc, relationObjects, t))
      .then(async doc => {
        // Awaited, so the caller can read its own write on another connection.
        if (!transactionProvided) {
          await t!.commit();
        }
        return doc;
      })
      .then(doc => (doc ? this.createdDocument(doc, relationObjects) : doc))
      .catch(async err => {
        if (!transactionProvided && !(t as any).finished) {
          await t!.rollback();
        }
        throw err;
      });
    unwrap(obj, this.objectPaths);
    await this.addPermissionToData(obj, options);
    return obj;
  }

  /** A created document as a read returns it, given the ids of its array relations. */
  private createdDocument(doc: Model, relationObjects: Indexable) {
    const document = parseCreateRelations(doc.toJSON(), this.extractedRelations);
    for (const relation of unpopulatedArrayRelations(this)) {
      document[relation] = relationObjects[relation] ?? [];
    }
    return document;
  }

  async createMany(
    query: MultiDocQuery,
    options?: {
      transaction?: DatabaseTransaction;
      scope?: string;
      userId?: string;
    },
  ) {
    await this.createPermissionCheck(options?.userId, options?.scope);
    const parsedQuery: ParsedQuery[] = this.parseStringToQuery(query) as ParsedQuery[];
    const provided = this.nativeTransaction(options);
    const t =
      provided ??
      (await this.sequelize.transaction({ type: Transaction.TYPES.IMMEDIATE }));
    const relationObjects: Indexable[] = parsedQuery.map(document => {
      processCreateQuery(document, this.objectPaths);
      return extractRelationsModification(this, document);
    });
    const docs = await this.model
      .bulkCreate(parsedQuery, { transaction: t })
      .then(async docs => {
        for (const [i, doc] of docs.entries()) {
          await createWithPopulation(this, doc, relationObjects[i], t);
        }
        if (!provided) await t.commit();
        return docs;
      })
      .then(docs => {
        return docs.map((doc, i) => {
          const document = this.createdDocument(doc, relationObjects[i]);
          unwrap(document, this.objectPaths);
          return document;
        });
      })
      .catch(async err => {
        if (!provided && !(t as any).finished) await t.rollback();
        throw err;
      });
    await this.addPermissionToData(docs, options);
    return docs;
  }

  /** Array relations are looked up by the primary key, whatever fields were selected. */
  private withPrimaryKey(attributes: unknown, arrayRelations: string[]) {
    const key = this.model.primaryKeyAttribute;
    if (arrayRelations.length > 0 && Array.isArray(attributes)) {
      if (!attributes.includes(key)) attributes.push(key);
    }
    return attributes as FindAttributeOptions;
  }

  async findOne(
    query: Query,
    options?: {
      transaction?: DatabaseTransaction;
      userId?: string;
      scope?: string;
      select?: string;
      populate?: string[];
      readPreference?: string;
    },
  ) {
    const filter = await this.getAuthorizedQuery(
      'read',
      query as Indexable,
      false,
      options?.userId,
      options?.scope,
      options?.transaction,
    );
    if (isNil(filter) && !isNil(query)) {
      return null;
    }
    const { filter: parsedFilter, parsingResult } = parseQueryFilter(
      this,
      this.parseStringToQuery(filter),
      {
        populate: options?.populate,
        select: options?.select,
      },
    );
    const arrayRelations = unpopulatedArrayRelations(this, options);
    const findOptions: FindOptions = {
      where: parsedFilter!,
      nest: true,
      transaction: this.nativeTransaction(options),
      attributes: this.withPrimaryKey(parsingResult.attributes, arrayRelations),
      include: includeRelations(
        this,
        parsingResult.requiredRelations,
        options?.populate || [],
      ),
    };

    incrementDbQueries();
    const doc = await this.model.findOne(findOptions);
    if (!doc) return doc;
    const document = doc.toJSON();
    await addRelatedIds(this, [document], options, findOptions.transaction);
    unwrap(document, this.objectPaths, this.extractedRelations);
    return document;
  }

  async sync() {
    if (this.isView) return;
    await this.syncTable();
    for (const relation in this.extractedRelations) {
      if (!this.extractedRelations.hasOwnProperty(relation)) continue;
      const value = this.extractedRelations[relation];
      // many-to-many relations cannot be null
      if (!Array.isArray(value)) continue;
      const item = value[0];
      // The join table references the table of the related schema, which may still be on
      // its way: schemas that relate to each other are registered together.
      if (!item.synced && !item.originalSchema.modelOptions.conduit?.noSync) {
        await item.syncTable();
      }
      const { through } = this.model.associations[relation] as any;
      await through.model.sync({ alter: { drop: false } });
    }
    this.synced = true;
  }

  private tableSync?: Promise<unknown>;

  /**
   * Creates or extends the table, without the join tables. Callers that overlap share one
   * run: two at once create the same table or index twice, and one of them fails.
   */
  private syncTable() {
    this.tableSync ??= this.addRequiredColumns()
      .then(() => this.model.sync({ alter: { drop: false } }))
      .finally(() => (this.tableSync = undefined));
    return this.tableSync;
  }

  /**
   * Adds the columns of new required fields without NOT NULL if the table has rows, which
   * have no value yet: the database refuses the column otherwise. New documents need one.
   */
  private async addRequiredColumns() {
    const queryInterface = this.sequelize.getQueryInterface();
    const table = this.model.getTableName();
    if (!(await queryInterface.tableExists(table))) return;
    const columns = await queryInterface.describeTable(table);
    const added = Object.values(this.model.getAttributes()).filter(
      ({ field, allowNull, primaryKey, defaultValue }) =>
        !columns[field!] && allowNull === false && !primaryKey && isNil(defaultValue),
    );
    if (
      added.length === 0 ||
      !(await this.model.findOne({ attributes: [this.model.primaryKeyAttribute] }))
    )
      return;
    for (const attribute of added) {
      await queryInterface.addColumn(table, attribute.field!, {
        ...attribute,
        allowNull: true,
      } as ModelAttributeColumnOptions);
    }
  }

  /**
   * Drops and re-types columns too. As in addRequiredColumns(), a required column stays
   * nullable while there are rows without a value.
   */
  async alterTable() {
    const table = this.model.getTableName();
    const columns = await this.sequelize.getQueryInterface().describeTable(table);
    // what sync() reads the definitions from; missing in the types of Sequelize
    const attributes = { ...(this.model as Indexable).fieldRawAttributesMap };
    for (const [column, attribute] of Object.entries<Indexable>(attributes)) {
      if (attribute.allowNull !== false || !columns[column]?.allowNull) continue;
      const withoutValue = await this.model.findOne({
        attributes: [this.model.primaryKeyAttribute],
        where: { [attribute.fieldName]: null },
      });
      if (withoutValue) attributes[column] = { ...attribute, allowNull: true };
    }
    // only for this sync: new documents still need the value
    const model: ModelStatic<any> = Object.create(this.model, {
      fieldRawAttributesMap: { value: attributes },
    });
    await model.sync({ alter: true });
  }

  async findMany(
    query: Query,
    options?: {
      transaction?: DatabaseTransaction;
      skip?: number;
      limit?: number;
      select?: string;
      sort?: { [field: string]: -1 | 1 };
      populate?: string[];
      userId?: string;
      scope?: string;
      response?: ResponseCollector;
    },
  ) {
    const { query: filter, modified } = await this.getPaginatedAuthorizedQuery(
      'read',
      query as Indexable,
      options?.userId,
      options?.scope,
      options?.skip,
      options?.limit,
      options?.sort,
      options?.transaction,
    );
    if (isNil(filter)) {
      return [];
    }
    const { filter: parsedFilter, parsingResult } = parseQueryFilter(
      this,
      this.parseStringToQuery(filter),
      {
        populate: options?.populate,
        select: options?.select,
      },
    );
    const arrayRelations = unpopulatedArrayRelations(this, options);
    const findOptions: FindOptions = {
      where: parsedFilter,
      nest: true,
      transaction: this.nativeTransaction(options),
      attributes: this.withPrimaryKey(parsingResult.attributes, arrayRelations),
      include: includeRelations(
        this,
        parsingResult.requiredRelations,
        options?.populate || [],
      ),
    };
    if (!isNil(options?.skip) && !modified) {
      findOptions.offset = options!.skip;
    }
    if (!isNil(options?.limit) && !modified) {
      findOptions.limit = options!.limit;
    }
    if (!isNil(options?.sort)) {
      findOptions.order = this.parseSort(options!.sort);
    }

    const docs = await this.model.findAll(findOptions);
    const documents: any[] = docs.map(doc => doc.toJSON());
    await addRelatedIds(this, documents, options, findOptions.transaction);
    for (const document of documents) {
      unwrap(document, this.objectPaths, this.extractedRelations);
    }
    if (!options?.response) return documents;
    options.response.addAll(documents);
    return options.response.end();
  }

  async deleteMany(
    query: Query,
    options?: {
      transaction?: DatabaseTransaction;
      userId?: string;
      scope?: string;
    },
  ) {
    const authorized = await this.getAuthorizedQuery(
      'delete',
      this.parseStringToQuery(query),
      true,
      options?.userId,
      options?.scope,
      options?.transaction,
    );
    if (isNil(authorized)) {
      return { deletedCount: 0 };
    }
    const { filter: parsedFilter, parsingResult } = parseQueryFilter(this, authorized);
    const transaction = this.nativeTransaction(options);
    const docs = await this.model.findAll({
      where: parsedFilter,
      include: includeRelations(this, parsingResult.requiredRelations, []),
      transaction,
    });
    if (docs.length === 0) {
      return { deletedCount: 0 };
    }
    const pk = this.model.primaryKeyAttribute;
    const deletedCount = await this.model.destroy({
      where: { [pk]: docs.map(doc => doc.get(pk)) },
      transaction,
    });
    return { deletedCount };
  }

  async deleteOne(
    query: Query,
    options?: {
      transaction?: DatabaseTransaction;
      userId?: string;
      scope?: string;
    },
  ) {
    const authorized = await this.getAuthorizedQuery(
      'delete',
      this.parseStringToQuery(query),
      false,
      options?.userId,
      options?.scope,
      options?.transaction,
    );
    if (isNil(authorized)) {
      return { deletedCount: 0 };
    }
    const { filter: parsedFilter, parsingResult } = parseQueryFilter(this, authorized);
    const transaction = this.nativeTransaction(options);
    const doc = await this.model.findOne({
      where: parsedFilter!,
      include: includeRelations(this, parsingResult.requiredRelations, []),
      transaction,
    });
    if (!doc) {
      return { deletedCount: 0 };
    }
    const pk = this.model.primaryKeyAttribute;
    const deletedCount = await this.model.destroy({
      where: { [pk]: doc.get(pk) },
      transaction,
    });
    return { deletedCount };
  }

  async countDocuments(
    query: Query,
    options?: {
      transaction?: DatabaseTransaction;
      userId?: string;
      scope?: string;
    },
  ): Promise<number> {
    if (!isNil(options?.userId) || !isNil(options?.scope)) {
      const view = await this.permissionCheck('read', options?.userId, options?.scope);
      if (view) {
        return view.countDocuments(query, {
          userId: undefined,
          scope: undefined,
          transaction: options?.transaction,
        });
      }
    }
    let parsedQuery: ParsedQuery;
    if (typeof query === 'string') {
      parsedQuery = JSON.parse(query);
    } else {
      parsedQuery = query;
    }
    incrementDbQueries();
    const parsingResult = parseQuery(
      this.originalSchema,
      parsedQuery,
      this.adapter.sequelize.getDialect(),
      this.extractedRelations,
      {},
      this.objectDotPaths,
      this.objectDotPathMapping,
    );
    return this.model.count({
      where: parsingResult.query,
      include: includeRelations(this, parsingResult.requiredRelations, []),
      transaction: this.nativeTransaction(options),
    });
  }

  async updateMany(
    filterQuery: Query,
    query: SingleDocQuery,
    options?: {
      transaction?: DatabaseTransaction;
      populate?: string[];
      userId?: string;
      scope?: string;
    },
  ) {
    const parsedQuery: ParsedQuery = this.parseStringToQuery(query);
    const parsedFilterQuery = await this.getAuthorizedQuery(
      'edit',
      this.parseStringToQuery(filterQuery),
      true,
      options?.userId,
      options?.scope,
      options?.transaction,
    );
    if (isNil(parsedFilterQuery)) {
      return [];
    }
    const parsingResult = parseQuery(
      this.originalSchema,
      parsedFilterQuery,
      this.adapter.sequelize.getDialect(),
      this.extractedRelations,
      {},
      this.objectDotPaths,
      this.objectDotPathMapping,
    );
    incrementDbQueries();
    const provided = this.nativeTransaction(options);
    const docs = await this.model.findAll({
      where: parsingResult.query,
      attributes: ['_id'],
      transaction: provided,
    });
    const t =
      provided ??
      (await this.sequelize.transaction({ type: Transaction.TYPES.IMMEDIATE }));
    const transaction = options?.transaction ?? new DatabaseTransaction(t);
    try {
      if (!provided && docs.length > 1) {
        // All at once, and always in the same order: a row that is locked after another
        // one was read can have changed in between, see updateLock.
        await this.model.findAll({
          where: { _id: docs.map(doc => doc._id) },
          attributes: ['_id'],
          order: [['_id', 'ASC']],
          transaction: t,
          lock: this.updateLock(t),
        });
      }
      const data = await Promise.all(
        docs.map(doc =>
          this.findByIdAndUpdate(doc._id, parsedQuery, {
            populate: options?.populate,
            transaction,
          }),
        ),
      );
      if (!provided) await t.commit();
      return data;
    } catch (e) {
      if (!provided) await t.rollback();
      throw e;
    }
  }

  /** Drops the table, after the join tables that refer to it. */
  async drop() {
    for (const relation of Object.keys(this.extractedRelations)) {
      if (!Array.isArray(this.extractedRelations[relation])) continue;
      await (this.model.associations[relation] as any).through.model.drop();
    }
    await this.model.drop();
  }

  async columnExistence(columns: string[]): Promise<boolean> {
    const dialect = this.adapter.sequelize.getDialect();
    let result: string[];
    if (dialect === 'sqlite') {
      result = await this.model
        .sequelize!.query(`PRAGMA table_info(${this.originalSchema.collectionName});`)
        .then(r => r[0].map((obj: any) => obj.name));
    } else {
      // MySQL 8 returns the columns of information_schema in upper case, hence the alias
      const database = dialect === 'postgres' ? '' : 'AND table_schema = DATABASE()';
      const found = await this.sequelize.query<{ column_name: string }>(
        `SELECT column_name AS column_name FROM information_schema.columns
              WHERE table_name = '${this.originalSchema.collectionName}' ${database};`,
        { type: QueryTypes.SELECT },
      );
      result = found.map(column => column.column_name);
    }
    return columns.every(column => result.includes(column));
  }

  protected parseSort(sort: { [field: string]: -1 | 1 }) {
    const order: Order = [];
    Object.keys(sort).forEach(field => {
      order.push([field, sort[field] === 1 ? 'ASC' : 'DESC'] as OrderItem);
    });
    return order;
  }

  findByIdAndReplace(
    id: string,
    query: SingleDocQuery,
    options?: {
      transaction?: DatabaseTransaction;
      userId?: string;
      scope?: string;
      populate?: string[];
      keepHidden?: boolean;
    },
  ): Promise<any> {
    const completeDoc: ParsedQuery = { ...this.parseStringToQuery(query) };
    // remove operators since it is not supported for replace ops
    for (const key of Object.keys(completeDoc)) {
      if (key.startsWith('$')) {
        delete completeDoc[key];
      }
    }
    const fields = this.originalSchema.compiledFields;
    for (const key of Object.keys(this.schema.fields)) {
      const path = this.objectDotPathMapping[key] ?? key;
      if (options?.keepHidden && isHiddenPath(fields, path)) continue;
      if (!completeDoc.hasOwnProperty(key)) {
        completeDoc[key] = null;
      }
    }
    delete completeDoc._id;
    delete completeDoc.createdAt;
    return this.findByIdAndUpdate(id, completeDoc, options);
  }

  parseStringToQuery(
    query: Query | SingleDocQuery | MultiDocQuery | null,
  ): ParsedQuery | ParsedQuery[] {
    return typeof query === 'string'
      ? JSON.parse(query)
      : (query as Indexable | Indexable[]);
  }

  replaceOne(
    filterQuery: Query,
    query: SingleDocQuery,
    options?: {
      transaction?: DatabaseTransaction;
      populate?: string[];
      userId?: string;
      scope?: string;
    },
  ): Promise<any> {
    return this.findOne(filterQuery, options).then(doc => {
      if (!doc) {
        throw new ModuleError(errors.DOCUMENT_NOT_FOUND);
      }
      return this.findByIdAndReplace(doc._id, query, options);
    });
  }

  async updateOne(
    filterQuery: Query,
    query: SingleDocQuery,
    options?: {
      userId?: string;
      scope?: string;
      populate?: string[];
      transaction?: DatabaseTransaction;
    },
  ): Promise<any> {
    const doc = await this.findOne(filterQuery, options);
    if (!doc) {
      throw new ModuleError(errors.DOCUMENT_NOT_FOUND);
    }
    // Keep the filter in the UPDATE so a conditional write is atomic. Authorization
    // is already enforced by the read above and by the edit check on the update.
    const { filter, parsingResult } = parseQueryFilter(
      this,
      this.parseStringToQuery(filterQuery),
    );
    const predicate = parsingResult.requiredRelations?.length ? undefined : filter;
    return this.findByIdAndUpdate(doc._id, query, options, predicate);
  }
}

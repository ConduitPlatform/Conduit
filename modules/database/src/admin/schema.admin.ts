import {
  ConduitGrpcSdk,
  ConduitModel,
  ConduitSchema,
  ConduitSchemaOptions,
  Indexable,
  ModelOptionsIndexes,
  ParsedRouterRequest,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import {
  cloneDeep,
  isEmpty,
  isArray,
  isEqual,
  isNil,
  isPlainObject,
  merge,
  sortBy,
  union,
} from 'lodash-es';
import { validatePermissions, validateSchemaInput } from '../utils/utilities.js';
import { SchemaController } from '../controllers/cms/schema.controller.js';
import { CustomEndpointController } from '../controllers/customEndpoints/customEndpoint.controller.js';
import { DatabaseAdapter } from '../adapters/DatabaseAdapter.js';
import { MongooseSchema } from '../adapters/mongoose-adapter/MongooseSchema.js';
import { SequelizeSchema } from '../adapters/sequelize-adapter/SequelizeSchema.js';
import {
  _ConduitSchema,
  ConduitDatabaseSchema,
  DeclaredSchemaExtension,
  ParsedQuery,
} from '../interfaces/index.js';
import { SchemaConverter } from '../utils/SchemaConverter.js';
import {
  assertFilterableFields,
  getFilterableFields,
  keepFilterableFields,
} from '../handlers/cms/listFilters.js';
import { parseSortParam } from '../handlers/utils.js';
import { findSchemaCollision } from '../utils/schemaCollision.js';
import { validateFieldChanges } from '../adapters/utils/validateFieldChanges.js';
import {
  flattenFields,
  relationTargets,
} from '../adapters/sequelize-adapter/utils/extractors/index.js';
import { containsLikePattern } from '../utils/likePattern.js';
import {
  ADMIN_INDEX_CALLER,
  canonicalizeDeclaredIndexFields,
  collectExistingIndexNames,
  collectSchemaIndexFields,
  ensureIndexName,
  resolveIndexName,
} from '../adapters/utils/indexes.js';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';

type ExportedCmsSchema = Pick<
  ConduitDatabaseSchema,
  'name' | 'fields' | 'modelOptions' | 'ownerModule' | 'collectionName'
>;

type ExportedCmsExtension = {
  schemaName: string;
  extension: Omit<DeclaredSchemaExtension, 'ownerModule'>;
};

/** What an import did, also when it failed part way. */
export type SchemaImportReport = {
  schemas: { created: number; updated: number; warnings: string[] };
  extensions: { created: number; updated: number; warnings: string[] };
};

export const emptyImportReport = (): SchemaImportReport => ({
  schemas: { created: 0, updated: 0, warnings: [] },
  extensions: { created: 0, updated: 0, warnings: [] },
});

const SYSTEM_FIELDS = ['_id', 'createdAt', 'updatedAt'];

/** Schemas of tables that Conduit found. It does not create or change those tables. */
function isIntrospected(modelOptions: ConduitSchemaOptions | undefined): boolean {
  return !!modelOptions?.conduit?.noSync;
}

/** Such a schema keeps its collection name, which gets the prefix of Conduit otherwise. */
function keepsCollectionName(modelOptions: ConduitSchemaOptions | undefined): boolean {
  return !!modelOptions?.conduit?.imported || isIntrospected(modelOptions);
}

/**
 * The first field with 'allowNull' that is also required, which MongoDB does not accept.
 * The fields of SQL introspection are such.
 */
function requiredWithAllowNull(fields: ConduitModel): string | undefined {
  const flat = flattenFields(fields);
  return Object.keys(flat).find(key => {
    const field = flat[key];
    return (
      isPlainObject(field) &&
      Object.hasOwn(field, 'allowNull') &&
      !!(field.required || field.primaryKey || field.unique)
    );
  });
}

/**
 * The fields of an extension that a new schema has to be created with, as it does not
 * accept extensions afterwards.
 */
function createdWith(
  schema: ExportedCmsSchema,
  extensions: ExportedCmsExtension[],
  model: ConduitDatabaseSchema | undefined,
): ConduitModel | undefined {
  if (model || schema.modelOptions?.conduit?.permissions?.extendable !== false) return;
  return extensions.find(e => e.schemaName === schema.name)?.extension.fields;
}

/** The fields of an object that has fields of its own, written either way. */
function nestedFields(field: any): Indexable | undefined {
  if (!isPlainObject(field)) return;
  if (!Object.hasOwn(field, 'type')) return field;
  return isPlainObject(field.type) ? field.type : undefined;
}

/** The fields, as paths, whose stored data the new fields no longer cover. */
function removedFields(
  before: Indexable,
  after: Indexable,
  prefix: string = '',
): string[] {
  return Object.keys(before).flatMap(key => {
    if (!prefix && SYSTEM_FIELDS.includes(key)) return [];
    const path = `${prefix}${key}`;
    if (!Object.hasOwn(after, key)) return [path];
    const [old, next] = [nestedFields(before[key]), nestedFields(after[key])];
    if (old && next) return removedFields(old, next, `${path}.`);
    return old || next ? [path] : [];
  });
}

/** Another SQL type can change the stored values. A longer string cannot. */
function changesSqlType(before: any, after: any): boolean {
  const [old, next] = [nestedFields(before), nestedFields(after)];
  if (old && next) {
    return Object.keys(old).some(key => changesSqlType(old[key], next[key]));
  }
  if (isNil(after) || before?.sqlType === after.sqlType) return false;
  return !(after.sqlType === 'TEXT' && before?.type === 'String');
}

/** Refuses a change of the type of a field, whose column would not fit the schema. */
function assertSameTypes(schemaName: string, before: Indexable, after: Indexable) {
  for (const key of Object.keys(before)) {
    if (!Object.hasOwn(after, key)) continue;
    const targets = relationTargets({ [key]: after[key] });
    for (const [path, target] of Object.entries(
      relationTargets({ [key]: before[key] }),
    )) {
      // the stored ids would refer to nothing in the other schema
      if (targets[path] && targets[path] !== target) {
        throw new ModuleError({
          ...errors.SCHEMA_FIELD_CHANGE_FORBIDDEN,
          message: `Cannot import '${schemaName}'. The related schema of field '${path}' cannot be changed`,
        });
      }
    }
    const field = (fields: Indexable) =>
      ({ compiledFields: { [key]: fields[key] } }) as unknown as ConduitDatabaseSchema;
    let changed = changesSqlType(before[key], after[key]);
    try {
      validateFieldChanges(field(before), field(after), true);
    } catch (e) {
      if (!(e instanceof ModuleError)) throw e;
      changed = true;
    }
    if (!changed) continue;
    throw new ModuleError({
      ...errors.SCHEMA_FIELD_CHANGE_FORBIDDEN,
      message: `Cannot import '${schemaName}'. The type of field '${key}' cannot be changed`,
    });
  }
}

/** The options as the target would keep them, without those that are reported apart. */
function comparableOptions(modelOptions: ConduitSchemaOptions) {
  const options = SchemaConverter.getModelOptions({
    cmsSchema: true,
    existingModelOptions: cloneDeep(modelOptions),
  });
  delete options.conduit!.cms.crudOperations.read.filterableFields;
  options.indexes = sortBy(options.indexes ?? [], index => JSON.stringify(index.fields));
  return options;
}

function differingPaths(a: any, b: any, path: string = ''): string[] {
  if (!isPlainObject(a) || !isPlainObject(b)) return isEqual(a, b) ? [] : [path];
  return union(Object.keys(a), Object.keys(b)).flatMap(key =>
    differingPaths(a[key], b[key], path ? `${path}.${key}` : key),
  );
}

type FieldWarnings = {
  schemas: Map<string, string[]>;
  extensions: Map<string, string[]>;
};

function withExtensions(
  fields: ConduitModel,
  extensions: DeclaredSchemaExtension[] | undefined,
): ConduitModel {
  return Object.assign({}, fields, ...(extensions ?? []).map(ext => ext.fields));
}

/**
 * Rejects fields that an extension defines in another way. The definition of the extension
 * would win, so the change would have no effect.
 */
function assertNotExtended(
  schemaName: string,
  fields: ConduitModel,
  extensions: DeclaredSchemaExtension[] | undefined,
) {
  for (const extension of extensions ?? []) {
    const field = Object.keys(extension.fields).find(
      name =>
        Object.hasOwn(fields, name) && !isEqual(fields[name], extension.fields[name]),
    );
    if (!field) continue;
    throw new ModuleError({
      ...errors.EXTENSION_FIELD_DUPLICATE,
      message: `Field '${field}' of '${schemaName}' comes from an extension of '${extension.ownerModule}'. Change or remove it there!`,
    });
  }
}

export class SchemaAdmin {
  constructor(
    private readonly grpcSdk: ConduitGrpcSdk,
    private readonly database: DatabaseAdapter<MongooseSchema | SequelizeSchema>,
    private readonly schemaController: SchemaController,
    private readonly customEndpointController: CustomEndpointController,
  ) {}

  /** All schemas and extensions of the database module, with CMS on or off. */
  async exportSchemas(): Promise<UnparsedRouterResponse> {
    const declared = this.database.getSchemaModel('_DeclaredSchema').model;
    const notSystem = { name: { $nin: this.database.systemSchemas } };
    const schemas: ExportedCmsSchema[] = await declared.findMany(
      { ownerModule: 'database', ...notSystem },
      {
        select: 'name fields modelOptions ownerModule collectionName',
        sort: {
          updatedAt: 1,
        },
      },
    );
    const extended: Pick<ConduitDatabaseSchema, 'name' | 'extensions'>[] =
      await declared.findMany(
        { extensions: { $exists: true }, ...notSystem },
        {
          select: 'name extensions',
          sort: {
            updatedAt: 1,
          },
        },
      );
    const extensions = extended.flatMap(schema => {
      const dbExtension = schema.extensions?.find(e => e.ownerModule === 'database');
      if (!dbExtension) return [];
      const { extensions: _, name: schemaName, ...rest } = schema;
      const { ownerModule: __, ...extension } = dbExtension;
      return { ...rest, schemaName, extension };
    });
    return { schemas, extensions: extensions as ExportedCmsExtension[] };
  }

  /** Refuses what cannot be imported before anything is, and tells what will be different. */
  private checkImport(
    schemas: ExportedCmsSchema[],
    extensions: ExportedCmsExtension[],
    models: ConduitDatabaseSchema[],
  ): string[] {
    const otherOptions: string[] = [];
    const unchangedLists: string[] = [];
    const unusable: string[] = [];
    const isMongo = this.database.getDatabaseType() === 'MongoDB';
    for (const { name, fields, modelOptions, collectionName } of schemas) {
      const model = models.find(m => m.name === name);
      const refused = isMongo ? requiredWithAllowNull(fields) : undefined;
      if (refused) {
        throw new ModuleError({
          ...errors.SCHEMA_FIELDS_INVALID,
          message: `Cannot import '${name}'. Field '${refused}' is required and has 'allowNull', which MongoDB does not accept. Schemas introspected from a SQL database have such fields.`,
        });
      }
      if (!model && !collectionName && keepsCollectionName(modelOptions)) {
        throw new ModuleError({
          ...errors.SCHEMA_OPTIONS_INVALID,
          message: `Cannot import '${name}'. A new introspected schema needs 'collectionName'!`,
        });
      }
      if (model?.ownerModule === 'database') {
        assertNotExtended(name, fields, model.extensions);
      }
      if (!modelOptions) {
        // an existing schema keeps its own
        if (model) continue;
        throw new ModuleError({
          ...errors.SCHEMA_OPTIONS_INVALID,
          message: `Cannot import '${name}'. A new schema needs 'modelOptions'!`,
        });
      }
      const filterable = getFilterableFields(modelOptions);
      if (!model) {
        if (!filterable) continue;
        const extension = extensions.find(e => e.schemaName === name)?.extension;
        const schema = { fields: { ...fields, ...extension?.fields }, modelOptions };
        // older exports lack extensions, whose fields can be in the list
        const { kept, problems } = keepFilterableFields(schema, filterable);
        assertFilterableFields(schema, kept);
        for (const field of problems.keys()) unusable.push(`'${field}' of '${name}'`);
        continue;
      }
      const paths = differingPaths(
        comparableOptions(model.modelOptions),
        comparableOptions(modelOptions),
      );
      if (paths.length > 0) otherOptions.push(`'${name}' (${paths.join(', ')})`);
      const existing = getFilterableFields(model.modelOptions);
      const sorted = (list: string[] | null) => list && [...list].sort();
      if (!isEqual(sorted(filterable), sorted(existing))) unchangedLists.push(name);
    }
    const warnings: string[] = [];
    if (otherOptions.length > 0) {
      warnings.push(
        `The options of existing schemas are not changed. The import has other options for ${otherOptions.join(', ')}.`,
      );
    }
    if (unchangedLists.length > 0) {
      const names = unchangedLists.map(name => `'${name}'`).join(', ');
      warnings.push(
        `The import has other filterable fields for ${names}. The options of existing schemas are not changed, so set them with PATCH /database/schemas/:id.`,
      );
    }
    if (unusable.length > 0) {
      warnings.push(
        `The filterable fields leave out ${unusable.join(', ')}, which do not exist or cannot be used. If they come from an extension that the import does not have, add it, then set the filterable fields with PATCH /database/schemas/:id.`,
      );
    }
    return warnings;
  }

  /**
   * Refuses relations to schemas that neither exist nor come with the import, and orders
   * the schemas so that each one comes after the new ones that it has a relation to.
   * Registering a schema waits, without a limit, for those that are missing.
   */
  private async orderByRelations(
    schemas: ExportedCmsSchema[],
    extensions: ExportedCmsExtension[],
    models: ConduitDatabaseSchema[],
  ) {
    const added = new Map(
      schemas.filter(s => !models.some(m => m.name === s.name)).map(s => [s.name, s]),
    );
    const waitsFor = new Map<string, string[]>();
    for (const schema of schemas) {
      const { name, fields } = schema;
      const model = models.find(m => m.name === name);
      const all = {
        ...withExtensions(fields, model?.extensions),
        ...createdWith(schema, extensions, model),
      };
      const missing = await this.database.missingRelatedSchemas(name, all);
      this.assertNoMissingSchemas(
        name,
        missing.filter(related => !added.has(related)),
      );
      waitsFor.set(name, missing);
    }
    for (const { schemaName, extension } of extensions) {
      const missing = await this.database.missingRelatedSchemas(
        schemaName,
        extension.fields,
      );
      this.assertNoMissingSchemas(
        schemaName,
        missing.filter(related => !added.has(related)),
      );
    }

    const ordered = new Set<ExportedCmsSchema>();
    const visit = (schema: ExportedCmsSchema, path: string[]) => {
      if (ordered.has(schema)) return;
      if (path.includes(schema.name)) {
        const cycle = [...path.slice(path.indexOf(schema.name)), schema.name];
        throw new ModuleError({
          ...errors.SCHEMA_FIELDS_INVALID,
          message: `Cannot import new schemas that refer to each other: ${cycle.map(n => `'${n}'`).join(' -> ')}. Create them without one of these relations, then add it.`,
        });
      }
      for (const related of waitsFor.get(schema.name)!) {
        visit(added.get(related)!, [...path, schema.name]);
      }
      ordered.add(schema);
    };
    schemas.forEach(schema => visit(schema, []));
    return [...ordered];
  }

  /**
   * On SQL, a list relation has a table of its own, which cannot refer to the missing
   * table of an introspected schema.
   */
  private async assertJoinedTablesExist(
    schemas: ExportedCmsSchema[],
    extensions: ExportedCmsExtension[],
    models: ConduitDatabaseSchema[],
  ) {
    if (this.database.getDatabaseType() === 'MongoDB') return;
    const added = [
      ...schemas.map(s => ({ name: s.name, fields: s.fields })),
      ...extensions.map(e => ({ name: e.schemaName, fields: e.extension.fields })),
    ];
    for (const { name, fields } of added) {
      const flat = flattenFields(fields);
      for (const [path, target] of Object.entries(relationTargets(fields))) {
        if (!isArray(flat[path]) && !isArray(flat[path].type)) continue;
        const related =
          models.find(m => m.name === target) ??
          schemas.find(s => s.name === target) ??
          this.database.models[target]?.originalSchema;
        if (!related || !isIntrospected(related.modelOptions)) continue;
        if (await this.database.tableExists(related.collectionName)) continue;
        throw new ModuleError({
          ...errors.SCHEMA_FIELDS_INVALID,
          message: `Cannot import '${name}'. Field '${path}' needs the table '${related.collectionName}' of the introspected schema '${target}', which does not exist`,
        });
      }
    }
  }

  /**
   * Refuses fields that would take over a column of another type: one that an earlier
   * import left out, or one of a table that was kept when its schema was deleted.
   * Returns the columns that the table of an introspected schema lacks.
   */
  private async assertColumnsFit(
    schema: Pick<ConduitDatabaseSchema, 'name' | 'collectionName' | 'modelOptions'>,
    after: ConduitModel,
    before?: ConduitModel,
  ) {
    const { columns, conflicts, missing } = await this.database.compareWithTable(
      schema,
      after,
    );
    // columns that already had the declaration that they get now
    const unchanged: string[] = [];
    if (before) {
      const [old, next] = [flattenFields(before), flattenFields(after)];
      const kept = Object.keys(next).filter(
        key =>
          !Object.hasOwn(old, key) &&
          (columns.includes(key) || columns.includes(`${key}Id`)),
      );
      // the column does not tell all of the type, the last declaration of the field does
      const versions = kept.length
        ? await this.database
            .getSchemaModel('MigratedSchemas')
            .model.findMany({ name: schema.name }, { sort: { createdAt: -1 } })
        : [];
      for (const key of kept) {
        const last = versions
          .map(
            (v: Indexable) =>
              flattenFields(withExtensions(v.schema.fields, v.schema.extensions))[key],
          )
          .find((field: unknown) => !isNil(field));
        if (last) assertSameTypes(schema.name, { [key]: last }, next as ConduitModel);
        if (isEqual(last, next[key])) unchanged.push(key, `${key}Id`);
      }
    }
    // never written by Conduit, and introspection does not keep their exact types
    if (isIntrospected(schema.modelOptions)) {
      return missing.filter(column => !SYSTEM_FIELDS.includes(column));
    }
    const refused = conflicts.filter(column => !unchanged.includes(column));
    if (refused.length === 0) return [];
    throw new ModuleError({
      ...errors.SCHEMA_FIELD_CHANGE_FORBIDDEN,
      message: `Cannot import '${schema.name}'. The type of ${refused.map(c => `'${c}'`).join(', ')} cannot be changed: the table has the column with another type`,
    });
  }

  private keptDataWarning(
    schema: Pick<ConduitDatabaseSchema, 'name' | 'modelOptions'>,
    fields: string[],
  ) {
    const { name: schemaName, modelOptions } = schema;
    const names = fields.map(f => `'${f}'`).join(', ');
    // the fields of an introspected schema cannot be edited with PUT
    const until =
      this.database.getDatabaseType() === 'MongoDB' || isIntrospected(modelOptions)
        ? ''
        : ' A later edit of the fields (PUT /database/schemas/:id) removes their columns.';
    return `'${schemaName}' no longer has the fields ${names}, which the import does not have. Their data is kept.${until}`;
  }

  private async introspectedWarnings(
    schemaName: string,
    collectionName: string,
    missing: string[],
  ) {
    const isMongo = this.database.getDatabaseType() === 'MongoDB';
    const storage = isMongo ? 'collection' : 'table';
    if (!(await this.database.tableExists(collectionName))) {
      return [
        `The ${storage} '${collectionName}' of '${schemaName}' does not exist. Conduit does not create it for an introspected schema, so add it with its data before the schema is used.`,
      ];
    }
    if (missing.length === 0) return [];
    const names = missing.map(c => `'${c}'`).join(', ');
    return [
      `The table '${collectionName}' of '${schemaName}' has no columns ${names}. Conduit does not change the table of an introspected schema, so add them before the schema is used.`,
    ];
  }

  /**
   * Refuses type changes. Returns what to report about the fields that the import leaves
   * out, once a schema or an extension has been imported.
   */
  private async checkFieldChanges(
    schemas: ExportedCmsSchema[],
    extensions: ExportedCmsExtension[],
    models: ConduitDatabaseSchema[],
  ) {
    const warnings: FieldWarnings = { schemas: new Map(), extensions: new Map() };
    for (const schema of schemas) {
      const { name, fields } = schema;
      const model = models.find(m => m.name === name);
      if (model && model.ownerModule !== 'database') continue;
      const extension = extensions.find(e => e.schemaName === name)?.extension;
      const before = model && withExtensions(model.fields, model.extensions);
      const after = model
        ? withExtensions(fields, model.extensions)
        : { ...fields, ...extension?.fields };
      if (before) assertSameTypes(name, before, after);
      const stored = model ?? schema;
      const missing = await this.assertColumnsFit(stored, after, before);
      const found: string[] = [];
      const removed = before ? removedFields(before, after) : [];
      if (removed.length > 0) {
        found.push(this.keptDataWarning(stored, removed));
        const required = removed.filter(field => (before as Indexable)[field]?.required);
        if (required.length > 0 && this.database.getDatabaseType() === 'sqlite') {
          found.push(
            `SQLite cannot make the columns of '${name}' optional, so documents without ${required.map(f => `'${f}'`).join(', ')} are refused.`,
          );
        }
      }
      if (isIntrospected(stored.modelOptions)) {
        found.push(
          ...(await this.introspectedWarnings(name, stored.collectionName, missing)),
        );
      }
      warnings.schemas.set(name, found);
    }
    for (const { schemaName, extension } of extensions) {
      const model = models.find(m => m.name === schemaName);
      if (!model) continue;
      const own = model.extensions?.find(e => e.ownerModule === 'database');
      const before = own?.fields ?? {};
      assertSameTypes(schemaName, before, extension.fields);
      const others = model.extensions?.filter(e => e !== own);
      await this.assertColumnsFit(
        model,
        { ...withExtensions(model.fields, others), ...extension.fields },
        withExtensions(model.fields, model.extensions),
      );
      const removed = removedFields(before, extension.fields);
      if (removed.length > 0) {
        warnings.extensions.set(schemaName, [this.keptDataWarning(model, removed)]);
      }
    }
    return warnings;
  }

  private async importSchema(
    schema: ExportedCmsSchema,
    model?: ConduitDatabaseSchema,
    extension?: ConduitModel,
    attach: boolean = false,
  ) {
    if (model && model.ownerModule !== 'database') {
      throw new ModuleError({
        ...errors.SCHEMA_IMPORT_OWNED,
        message: `Cannot import '${schema.name}'. Schema already owned by a module!`,
      });
    }
    const operation = model ? 'update' : 'create';
    if (!model) {
      this.assertSchemaNameAvailable(schema.name, schema.collectionName);
    }
    const imported = keepsCollectionName((model ?? schema).modelOptions);
    const modelOptions = SchemaConverter.getModelOptions({
      cmsSchema: true,
      existingModelOptions: (model ?? schema).modelOptions,
      importedSchema: imported,
    });
    const { fields, collectionName } = schema;
    const all = model
      ? withExtensions(fields, model.extensions)
      : // fields of an extension that is imported next stay filterable
        { ...fields, ...extension };
    this.dropStaleFilterableFields(schema.name, all, modelOptions);
    const created = new ConduitSchema(
      schema.name,
      fields,
      modelOptions,
      model?.collectionName ?? collectionName,
    );
    if (attach && extension) {
      const date = new Date();
      (created as ConduitDatabaseSchema).extensions = [
        {
          ownerModule: 'database',
          fields: extension,
          createdAt: date,
          updatedAt: date,
        },
      ];
    }
    await this.schemaController.createSchema(
      created,
      operation,
      imported,
      undefined,
      true,
    );
  }

  /** Imports, and adds what was done to `report` as it goes. */
  async applyImport(
    schemas: ExportedCmsSchema[],
    extensions: ExportedCmsExtension[],
    report: SchemaImportReport,
  ) {
    const targetSchemas = [
      ...schemas.map(s => s.name),
      ...extensions.map(e => e.schemaName),
    ];
    const models: ConduitDatabaseSchema[] = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findMany({ name: { $in: targetSchemas } });
    const optionWarnings = this.checkImport(schemas, extensions, models);
    const ordered = await this.orderByRelations(schemas, extensions, models);
    await this.assertJoinedTablesExist(schemas, extensions, models);
    const fieldWarnings = await this.checkFieldChanges(schemas, extensions, models);
    report.schemas.warnings.push(...optionWarnings);
    const attached = new Set<string>();
    for (const schema of ordered) {
      const model = models.find(m => m.name === schema.name);
      const attach = !!createdWith(schema, extensions, model);
      const extension = extensions.find(e => e.schemaName === schema.name)?.extension;
      await this.importSchema(schema, model, extension?.fields, attach);
      report.schemas[model ? 'updated' : 'created']++;
      report.schemas.warnings.push(...(fieldWarnings.schemas.get(schema.name) ?? []));
      if (!attach) continue;
      attached.add(schema.name);
      report.extensions.created++;
    }
    for (const ext of extensions) {
      if (attached.has(ext.schemaName)) continue;
      // a schema that this import created is not in the list that was read before it
      const model =
        models.find(m => m.name === ext.schemaName) ??
        (await this.database
          .getSchemaModel('_DeclaredSchema')
          .model.findOne({ name: ext.schemaName }, { readPreference: 'primary' }));
      if (!model) {
        throw new ModuleError({
          ...errors.EXTENSION_SCHEMA_MISSING,
          message: `Cannot create an extension for '${ext.schemaName}'. Schema doesn't exist!`,
        });
      }
      const own = (model as ConduitDatabaseSchema).extensions?.find(
        e => e.ownerModule === 'database',
      );
      // one that is there stays, also where extensions are no longer accepted
      const unchanged =
        model.modelOptions.conduit?.permissions?.extendable === false &&
        isEqual(own?.fields, ext.extension.fields);
      if (!unchanged) {
        await this.database.setSchemaExtension(
          ext.schemaName,
          'database',
          ext.extension.fields,
        );
      }
      report.extensions[own ? 'updated' : 'created']++;
      report.extensions.warnings.push(
        ...(fieldWarnings.extensions.get(ext.schemaName) ?? []),
      );
    }
    // the CRUD routes of the schemas were built without the extensions
    if (extensions.length > 0) this.schemaController.refreshAllRoutes();
  }

  async importSchemas(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { schemas, extensions } = call.request.params as {
      schemas: ExportedCmsSchema[];
      extensions?: ExportedCmsExtension[];
    };
    const report = emptyImportReport();
    await this.applyImport(schemas, extensions ?? [], report);
    const warning = [...report.schemas.warnings, ...report.extensions.warnings].join(' ');
    if (warning) {
      ConduitGrpcSdk.Logger.warn(warning);
      return `Schemas imported successfully. Warning: ${warning}`;
    }
    return 'Schemas imported successfully';
  }

  async getSchema(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const query: ParsedQuery = {
      _id: call.request.params.id,
    };
    const requestedSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findOne(query);
    if (isNil(requestedSchema)) {
      throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    }
    return requestedSchema;
  }

  async getSchemas(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { search, sort, enabled, owner } = call.request.params;
    const skip = call.request.params?.skip ?? 0;
    const limit = call.request.params?.limit ?? 25;

    const queryArray: Indexable[] = [
      {
        name: { $nin: this.database.systemSchemas },
        $or: [
          { parentSchema: { $exists: false } },
          { parentSchema: { $eq: null } },
          { parentSchema: { $eq: '' } },
        ],
      },
    ];
    if (owner && owner?.length !== 0) {
      queryArray.push({ ownerModule: { $in: owner } });
    }
    if (!isNil(search)) {
      queryArray.push({ name: { $ilike: containsLikePattern(search) } });
    }
    if (!isNil(enabled)) {
      if (enabled) {
        queryArray.push({
          $or: [
            { 'modelOptions.conduit.cms.enabled': enabled },
            { 'modelOptions.conduit.permissions.extendable': enabled },
          ],
        });
      } else if (!enabled && (!owner || owner?.length === 0)) {
        queryArray.push({ 'modelOptions.conduit.cms.enabled': enabled });
      }
    }
    const query: ParsedQuery = { $and: queryArray };
    let parsedSort: { [key: string]: -1 | 1 } | undefined = undefined;
    if (sort) {
      parsedSort = parseSortParam(sort);
    }
    const schemasPromise = this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findMany(query, { skip, limit, sort: parsedSort });
    const documentsCountPromise = this.database
      .getSchemaModel('_DeclaredSchema')
      .model.countDocuments(query);

    const [schemas, count] = await Promise.all([schemasPromise, documentsCountPromise]);

    return { schemas, count };
  }

  async getSchemasExtensions(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { sort } = call.request.params;
    const skip = call.request.params?.skip ?? 0;
    const limit = call.request.params?.limit ?? 25;
    const query = '{}';
    let parsedSort: { [key: string]: -1 | 1 } | undefined = undefined;
    if (sort) {
      parsedSort = parseSortParam(sort);
    }
    const schemaAdapter = this.database.getSchemaModel('_DeclaredSchema');
    const schemasExtensionsPromise = schemaAdapter.model.findMany(query, {
      skip,
      limit,
      select: 'name extensions',
      sort: parsedSort,
    });
    const totalCountPromise = schemaAdapter.model.countDocuments(query);

    const [schemasExtensions, count] = await Promise.all([
      schemasExtensionsPromise,
      totalCountPromise,
    ]).catch(ModuleError.rethrow(errors.SCHEMA_OPERATION_FAILED));
    return { schemasExtensions, count };
  }

  async createSchema(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { name, fields } = call.request.params;
    const existingSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findOne({ name });
    if (existingSchema) {
      throw new ModuleError(errors.SCHEMA_NAME_TAKEN);
    }
    this.assertSchemaNameAvailable(name);
    const modelOptions = SchemaConverter.getModelOptions({
      cmsSchema: true,
      cms: call.request.params.conduitOptions?.cms,
      permissions: call.request.params.conduitOptions?.permissions,
      authorization: call.request.params.conduitOptions?.authorization,
      realtime: call.request.params.conduitOptions?.realtime,
      readPreference: call.request.params.conduitOptions?.readPreference,
      timestamps: call.request.params.timestamps,
    });
    if (
      call.request.params.conduitOptions?.authorization?.enabled &&
      !this.grpcSdk.isAvailable('authorization')
    ) {
      throw new ModuleError(errors.SCHEMA_AUTHORIZATION_UNAVAILABLE);
    }
    validateSchemaInput(name, fields, modelOptions);
    const filterable = getFilterableFields(modelOptions);
    if (filterable) assertFilterableFields({ fields, modelOptions }, filterable);
    await this.assertRelatedSchemasExist({ name, fields });
    await this.schemaController.createSchema(
      new ConduitSchema(name, fields, modelOptions),
    );
    return await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findOne({ name }, { readPreference: 'primary' });
  }

  private assertSchemaNameAvailable(name: string, collectionName?: string) {
    const collision = findSchemaCollision(
      { name, collectionName },
      this.database.registeredSchemas.values(),
      schema => this.database.getCollectionName(schema as ConduitSchema),
    );
    if (collision) {
      throw new ModuleError({
        ...errors.SCHEMA_NAME_TAKEN,
        message: `Schema ${collision.reason} conflicts with existing schema '${collision.with}'`,
      });
    }
  }

  async putSchema(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id, fields } = call.request.params;
    if (isNil(fields) || isEmpty(fields)) {
      throw new ModuleError({
        ...errors.SCHEMA_FIELDS_INVALID,
        message: "Argument 'fields' is required and must be a non-empty object!",
      });
    }
    const requestedSchema = await this.checkRequestedSchema(id);
    assertNotExtended(requestedSchema.name, fields, requestedSchema.extensions);
    requestedSchema.fields = fields;
    const { modelOptions, beforeStore } = this.applySchemaOptionsUpdate(
      call,
      requestedSchema,
    );
    validateSchemaInput(requestedSchema.name, requestedSchema.fields, modelOptions);
    await this.assertRelatedSchemasExist(requestedSchema);

    return this.schemaController.createSchema(
      new ConduitSchema(requestedSchema.name, requestedSchema.fields, modelOptions),
      'update',
      false,
      beforeStore,
    );
  }

  async patchSchema(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { fields, conduitOptions } = call.request.params;
    if (!isNil(fields)) {
      ConduitGrpcSdk.Logger.warn(
        "PATCH /schemas/:id with 'fields' is deprecated and will be removed in a future release. Use PUT /schemas/:id to update schema fields instead.",
      );
      return this.putSchema(call);
    }
    if (isNil(conduitOptions)) {
      throw new ModuleError({
        ...errors.SCHEMA_OPTIONS_INVALID,
        message: "Argument 'conduitOptions' is required!",
      });
    }
    const requestedSchema = await this.checkRequestedSchema(call.request.params.id);
    const { modelOptions, beforeStore } = this.applySchemaOptionsUpdate(
      call,
      requestedSchema,
    );
    validateSchemaInput(requestedSchema.name, undefined, modelOptions);
    await this.assertRelatedSchemasExist(requestedSchema);

    // the fields stay, so do the columns that an import left
    return this.schemaController.createSchema(
      new ConduitSchema(requestedSchema.name, requestedSchema.fields, modelOptions),
      'update',
      false,
      beforeStore,
      true,
    );
  }

  /**
   * A change that waits for a related schema would be applied whenever that is created,
   * long after the request failed, and so would the changes queued behind it. They can
   * delete the documents of the schema.
   */
  private async assertRelatedSchemasExist(schema: {
    name: string;
    fields: ConduitModel;
    extensions?: DeclaredSchemaExtension[];
  }) {
    const missing = await this.database.missingRelatedSchemas(
      schema.name,
      withExtensions(schema.fields, schema.extensions),
    );
    this.assertNoMissingSchemas(schema.name, missing);
  }

  private assertNoMissingSchemas(schemaName: string, missing: string[]) {
    if (missing.length === 0) return;
    const names = missing.map(name => `'${name}'`).join(', ');
    throw new ModuleError({
      ...errors.SCHEMA_FIELDS_INVALID,
      message: `Schema '${schemaName}' has a relation to ${names}, which does not exist`,
    });
  }

  /**
   * The new options of a schema. Enabling authorization deletes all its documents, which
   * `beforeStore` does once nothing can refuse the change any more.
   */
  private applySchemaOptionsUpdate(
    call: ParsedRouterRequest,
    requestedSchema: ConduitDatabaseSchema,
  ) {
    const conduitOptions = call.request.params.conduitOptions;
    const sentFilterable = conduitOptions?.cms?.crudOperations?.read?.filterableFields;
    const fields = withExtensions(requestedSchema.fields, requestedSchema.extensions);
    if (!isNil(sentFilterable)) {
      const { modelOptions } = requestedSchema;
      assertFilterableFields({ fields, modelOptions }, sentFilterable);
    }
    const enablesAuthorization =
      !requestedSchema.modelOptions.conduit?.authorization?.enabled &&
      !!conduitOptions?.authorization?.enabled;
    const modelOptions = SchemaConverter.getModelOptions({
      cmsSchema: true,
      cms: conduitOptions?.cms,
      authorization: conduitOptions?.authorization,
      permissions: conduitOptions?.permissions,
      realtime: conduitOptions?.realtime,
      readPreference: conduitOptions?.readPreference,
      existingModelOptions: requestedSchema.modelOptions,
    });
    if (
      conduitOptions?.authorization?.enabled &&
      !this.grpcSdk.isAvailable('authorization')
    ) {
      throw new ModuleError(errors.SCHEMA_AUTHORIZATION_UNAVAILABLE);
    }
    this.dropStaleFilterableFields(requestedSchema.name, fields, modelOptions);
    if (!enablesAuthorization) return { modelOptions };
    // the model as it is now, which knows the columns that the table has
    const { model } = this.database.getSchemaModel(requestedSchema.name);
    return { modelOptions, beforeStore: () => model.deleteMany({}) };
  }

  /**
   * Removes the filterable fields that a change of the fields left without use. The list
   * stays on when it gets empty, so that their filters are refused and not ignored.
   */
  private dropStaleFilterableFields(
    schemaName: string,
    fields: ConduitModel,
    modelOptions: ConduitSchemaOptions,
  ) {
    const filterable = getFilterableFields(modelOptions);
    if (!filterable) return;
    const { kept, problems } = keepFilterableFields({ fields, modelOptions }, filterable);
    for (const [field, problem] of problems) {
      ConduitGrpcSdk.Logger.warn(
        `Clients cannot filter '${schemaName}' by '${field}': it ${problem}`,
      );
    }
    modelOptions.conduit!.cms.crudOperations.read.filterableFields = kept;
  }

  async deleteSchema(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id, deleteData } = call.request.params;
    const requestedSchema = await this.checkRequestedSchema(id);
    // Temp: error out until Admin handles this case
    const endpoints = await this.database
      .getSchemaModel('CustomEndpoints')
      .model.findMany({
        selectedSchema: id,
      });
    if (!isNil(endpoints) && endpoints.length !== 0) {
      throw new ModuleError(errors.SCHEMA_IN_USE_BY_CUSTOM_ENDPOINT);
    }

    const message = await this.database.deleteSchema(
      requestedSchema.name,
      deleteData,
      'database',
    );
    await this.database
      .getSchemaModel('CustomEndpoints')
      .model.deleteMany({ selectedSchema: id });

    this.schemaController.refreshRoutes();
    this.customEndpointController.refreshEndpoints();
    return message;
  }

  async deleteSchemas(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { ids, deleteData } = call.request.params;
    const requestedSchemas = await this.retrieveSchemasByIds(ids);
    for (const schema of requestedSchemas) {
      const endpoints = await this.database
        .getSchemaModel('CustomEndpoints')
        .model.countDocuments({
          selectedSchema: schema._id,
        });
      if (!isNil(endpoints) && endpoints > 0) {
        // Temp: error out until Admin handles this case
        throw new ModuleError(errors.SCHEMA_IN_USE_BY_CUSTOM_ENDPOINT);
      }
      await this.database.deleteSchema(schema.name, deleteData, 'database');
    }

    await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.deleteMany({ _id: { $in: ids } });
    await this.database
      .getSchemaModel('CustomEndpoints')
      .model.deleteMany({ selectedSchema: { $in: ids } });

    this.schemaController.refreshRoutes();
    this.customEndpointController.refreshEndpoints();
    return 'Schemas successfully deleted';
  }

  async toggleSchema(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id } = call.request.params;
    const requestedSchema = await this.checkRequestedSchema(id);
    requestedSchema.modelOptions.conduit.cms.enabled =
      !requestedSchema.modelOptions.conduit.cms.enabled;

    const updatedSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findByIdAndUpdate(requestedSchema._id, requestedSchema);
    if (isNil(updatedSchema)) {
      throw new ModuleError(errors.SCHEMA_TOGGLE_FAILED);
    }
    await this.database
      .getSchemaModel('CustomEndpoints')
      .model.updateMany(
        { selectedSchema: call.request.params.id },
        { enabled: requestedSchema.modelOptions.conduit.cms.enabled },
      );

    this.schemaController.refreshAllRoutes();
    this.customEndpointController.refreshEndpoints();

    return {
      name: updatedSchema.name,
      enabled: updatedSchema.modelOptions.conduit.cms.enabled,
    };
  }

  async toggleSchemas(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { ids, enabled } = call.request.params;
    const requestedSchemas = await this.retrieveSchemasByIds(ids);
    const updatedSchemas = await this.setCmsEnabled(requestedSchemas, enabled);
    if (isNil(updatedSchemas)) {
      throw new ModuleError(errors.SCHEMA_TOGGLE_FAILED);
    }

    await this.database
      .getSchemaModel('CustomEndpoints')
      .model.updateMany({ selectedSchema: { $in: ids } }, { enabled: enabled });

    this.schemaController.refreshAllRoutes();
    this.customEndpointController.refreshEndpoints();

    return {
      updatedSchemas,
      enabled,
    };
  }

  /**
   * On SQL, an update of the path 'modelOptions.conduit.cms.enabled' replaces all the
   * options, so each schema is stored with its own.
   */
  private async setCmsEnabled(
    schemas: (ConduitDatabaseSchema & { _id: string })[],
    enabled: boolean,
  ) {
    const declared = this.database.getSchemaModel('_DeclaredSchema').model;
    const owned = schemas.filter(
      s => s.ownerModule === 'database' && !this.database.systemSchemas.includes(s.name),
    );
    if (this.database.getDatabaseType() === 'MongoDB') {
      return declared.updateMany(
        { _id: { $in: owned.map(s => s._id) } },
        { 'modelOptions.conduit.cms.enabled': enabled },
      );
    }
    return Promise.all(
      owned.map(schema => {
        schema.modelOptions.conduit!.cms.enabled = enabled;
        return declared.findByIdAndUpdate(schema._id, {
          modelOptions: schema.modelOptions,
        });
      }),
    );
  }

  async setSchemaExtension(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const requestedSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findOne({ _id: call.request.params.schemaId });
    if (!requestedSchema) {
      throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    }
    const { name } = requestedSchema;
    const { fields } = call.request.params;
    await this.assertRelatedSchemasExist({ name, fields });
    await this.database
      .setSchemaExtension(name, 'database', fields)
      .catch(ModuleError.rethrow(errors.SCHEMA_OPERATION_FAILED));
    return this.database.getSchema(requestedSchema.name);
  }

  async setSchemaPerms(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id, extendable, canCreate, canModify, canDelete } = call.request.params;
    const permissions = {
      ...(extendable !== undefined && { extendable }),
      ...(canCreate !== undefined && { canCreate }),
      ...(canModify !== undefined && { canModify }),
      ...(canDelete !== undefined && { canDelete }),
    };
    validatePermissions(permissions);

    const requestedSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findOne({
        $and: [{ name: { $nin: this.database.systemSchemas } }, { _id: id }],
      });
    if (isNil(requestedSchema)) {
      throw new ModuleError({
        ...errors.SCHEMA_NOT_FOUND,
        message: "Schema does not exist or can't be modified",
      });
    }

    merge(requestedSchema.modelOptions.permissions, permissions);
    const updatedSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findByIdAndUpdate(requestedSchema._id, requestedSchema);
    if (isNil(updatedSchema)) {
      throw new ModuleError(errors.SCHEMA_PERMISSIONS_UPDATE_FAILED);
    }

    return 'Schema permissions updated successfully';
  }

  async getSchemaOwners(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { sort } = call.request.params;
    const modules: string[] = [];
    let parsedSort: { [key: string]: -1 | 1 } | undefined = undefined;
    if (sort) {
      parsedSort = parseSortParam(sort);
    }
    const schemas = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findMany({}, { select: 'ownerModule', sort: parsedSort });
    schemas.forEach((schema: ConduitSchema) => {
      if (!modules.includes(schema.ownerModule)) modules.push(schema.ownerModule);
    });
    return { modules };
  }

  async getIntrospectionStatus(): Promise<UnparsedRouterResponse> {
    let foreignSchemas = Array.from(this.database.foreignSchemaCollections);
    const pendingSchemas = (
      await this.database.getSchemaModel('_PendingSchemas').model.findMany({})
    ).map(
      (schema: { name: string; collectionName?: string }) =>
        schema.collectionName ?? schema.name,
    );
    foreignSchemas = foreignSchemas.filter(foreign => {
      return !pendingSchemas.find((pending: string) => {
        return pending === foreign;
      });
    });
    const importedSchemas: string[] = (
      await this.database
        .getSchemaModel('_DeclaredSchema')
        .model.findMany({ 'modelOptions.conduit.imported': true })
    ).map((schema: ConduitSchema) => schema.collectionName);
    return {
      foreignSchemas,
      foreignSchemaCount: foreignSchemas.length,
      pendingSchemas,
      pendingSchemasCount: pendingSchemas.length,
      importedSchemas,
      importedSchemaCount: importedSchemas.length,
    };
  }

  async introspectDatabase(): Promise<UnparsedRouterResponse> {
    const introspectedSchemas = await this.database.introspectDatabase();
    await Promise.all(
      introspectedSchemas.map(async (schema: ConduitSchema) => {
        if (isEmpty(schema.fields)) return null;
        await this.database.getSchemaModel('_PendingSchemas').model.create(
          JSON.stringify({
            name: schema.name,
            fields: schema.fields,
            modelOptions: schema.modelOptions,
          }),
        );
      }),
    );
    return 'Schemas successfully introspected';
  }

  async getPendingSchema(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const query: ParsedQuery = { _id: call.request.params.id };
    const requestedSchema = await this.database
      .getSchemaModel('_PendingSchemas')
      .model.findOne(query);
    if (isNil(requestedSchema)) {
      throw new ModuleError(errors.PENDING_SCHEMA_NOT_FOUND);
    }
    return requestedSchema;
  }

  async getPendingSchemas(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { search, sort } = call.request.params;
    const skip = call.request.params?.skip ?? 0;
    const limit = call.request.params?.limit ?? 25;
    let query = {};
    if (!isNil(search)) {
      query = { name: { $ilike: containsLikePattern(search) } };
    }
    let parsedSort: { [key: string]: -1 | 1 } | undefined = undefined;
    if (sort) {
      parsedSort = parseSortParam(sort);
    }
    const schemasPromise = this.database
      .getSchemaModel('_PendingSchemas')
      .model.findMany(query, { skip, limit, sort: parsedSort });
    const schemasCountPromise = this.database
      .getSchemaModel('_PendingSchemas')
      .model.countDocuments(query);
    const [schemas, count] = await Promise.all([schemasPromise, schemasCountPromise]);
    return { schemas, count };
  }

  async finalizeSchemas(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const schemas: _ConduitSchema[] = Object.values(call.request.params.schemas); // @dirty-type-cast
    if (schemas.length === 0) {
      // array check is required
      throw new ModuleError({
        ...errors.SCHEMA_IDS_REQUIRED,
        message: 'Argument schemas is required and must be a non-empty array!',
      });
    }
    const schemaNames = schemas.map(schema => schema.name);
    await Promise.all(
      schemas.map(async schema => {
        const importedName = schema.name.startsWith('_')
          ? `imp${schema.name}`
          : `imp_${schema.name}`;

        const modelOptions = SchemaConverter.getModelOptions({
          cmsSchema: true,
          existingModelOptions: schema.modelOptions,
          importedSchema: true,
        });
        const recreatedSchema = new ConduitSchema(
          importedName,
          schema.fields,
          modelOptions,
        );
        if (isNil(recreatedSchema.fields)) return null;
        recreatedSchema.ownerModule = 'database';
        (recreatedSchema as _ConduitSchema).collectionName = // @dirty-type-cast
          this.database.getCollectionName(schema); //keep collection name without prefix
        await this.database.createSchemaFromAdapter(recreatedSchema, true);
      }),
    );
    await this.database
      .getSchemaModel('_PendingSchemas')
      .model.deleteMany({ name: { $in: schemaNames } });
    return `${schemas.length} ${
      schemas.length > 1 ? 'schemas' : 'schema'
    } finalized successfully`;
  }

  async getDbSystemSchemas(): Promise<UnparsedRouterResponse> {
    return {
      databaseSystemSchemas: this.database.systemSchemas,
    };
  }

  async getDatabaseType(): Promise<UnparsedRouterResponse> {
    return this.database.getDatabaseType();
  }

  async getVectorCapabilities(
    call: ParsedRouterRequest,
  ): Promise<UnparsedRouterResponse> {
    return this.database.getVectorCapabilities(call.request.params.schemaName);
  }

  async createVectorIndex(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id, index } = call.request.params;
    const requestedSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findOne({ _id: id });
    if (isNil(requestedSchema)) {
      throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    }
    return this.database.createVectorIndex(requestedSchema.name, index);
  }

  async getVectorIndexes(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const id = call.request.params.id;
    const requestedSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findOne({ _id: id });
    if (isNil(requestedSchema)) {
      throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    }
    return { indexes: await this.database.getVectorIndexes(requestedSchema.name) };
  }

  async deleteVectorIndex(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id, indexName } = call.request.params;
    const requestedSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findOne({ _id: id });
    if (isNil(requestedSchema)) {
      throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    }
    return this.database.deleteVectorIndex(requestedSchema.name, indexName);
  }

  async vectorSearch(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { schemaName } = call.request.params;
    const results = await this.database.vectorSearch({
      schemaName,
      field: call.request.params.field,
      vector: call.request.params.vector,
      indexName: call.request.params.indexName,
      filter: call.request.params.filter,
      limit: call.request.params.limit,
      numCandidates: call.request.params.numCandidates,
      select: call.request.params.select,
      userId: call.request.context.user?._id,
      scope: call.request.params.scope,
      adminOperator: true,
    });
    return { results };
  }

  async createIndexes(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id, indexes } = call.request.params;
    const requestedSchema = await this.findDeclaredSchemaById(id);
    const schemaFields = collectSchemaIndexFields(requestedSchema);
    return await this.database.createIndexes(
      requestedSchema.name,
      (indexes as ModelOptionsIndexes[]).map(index =>
        canonicalizeDeclaredIndexFields(index, schemaFields),
      ),
      ADMIN_INDEX_CALLER,
      { privileged: true },
    );
  }

  async getIndexes(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const requestedSchema = await this.findDeclaredSchemaById(call.request.params.id);
    const indexes = await this.database.getIndexes(requestedSchema.name);
    return { indexes };
  }

  async deleteIndexes(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { id, indexNames } = call.request.params;
    const requestedSchema = await this.findDeclaredSchemaById(id);
    if (isNil(indexNames) || indexNames.length === 0) {
      throw new ModuleError({
        ...errors.INDEX_DEFINITION_INVALID,
        message: 'Index names should be a string array',
      });
    }
    return this.database.deleteIndexes(requestedSchema.name, indexNames);
  }

  async exportIndexes(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const skip = call.request.params?.skip ?? 0;
    const limit = call.request.params?.limit ?? 25;
    const query: Indexable = {
      name: { $nin: this.database.systemSchemas },
      $or: [
        { parentSchema: { $exists: false } },
        { parentSchema: { $eq: null } },
        { parentSchema: { $eq: '' } },
      ],
    };
    const schemaAdapter = this.database.getSchemaModel('_DeclaredSchema');
    const [schemas, count] = await Promise.all([
      schemaAdapter.model.findMany(query, {
        skip,
        limit,
        select: 'name',
        sort: { name: 1 },
      }),
      schemaAdapter.model.countDocuments(query),
    ]);
    const indexes: Array<ModelOptionsIndexes & { schemaName: string }> = [];
    for (const schema of schemas) {
      if (!this.database.models[schema.name]) continue;
      let schemaIndexes: ModelOptionsIndexes[];
      try {
        schemaIndexes = await this.database.getIndexes(schema.name);
      } catch (e) {
        ConduitGrpcSdk.Logger.warn(
          `Skipping indexes export for schema '${schema.name}': ${(e as Error).message}`,
        );
        continue;
      }
      if (isNil(schemaIndexes) || isEmpty(schemaIndexes)) continue;
      indexes.push(
        ...schemaIndexes.map(index => ({ ...index, schemaName: schema.name })),
      );
    }
    return { indexes, count };
  }

  async importIndexes(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { indexes } = call.request.params as {
      indexes: Array<ModelOptionsIndexes & { schemaName: string }>;
    };
    if (!Array.isArray(indexes) || indexes.length === 0) {
      throw new ModuleError({
        ...errors.INDEX_DEFINITION_INVALID,
        message: 'indexes must be a non-empty array',
      });
    }
    const bySchema = new Map<string, ModelOptionsIndexes[]>();
    for (const entry of indexes) {
      const { schemaName, ...rest } = entry;
      if (!schemaName) {
        throw new ModuleError({
          ...errors.INDEX_DEFINITION_INVALID,
          message: 'Each imported index needs schemaName',
        });
      }
      const bucket = bySchema.get(schemaName) ?? [];
      bucket.push(rest);
      bySchema.set(schemaName, bucket);
    }
    for (const [schemaName, schemaIndexes] of bySchema) {
      if (!this.database.models[schemaName]) {
        throw new ModuleError({
          ...errors.SCHEMA_NOT_FOUND,
          message: `Requested schema not found: ${schemaName}`,
        });
      }
      const collectionName =
        this.database.models[schemaName].originalSchema.collectionName ?? schemaName;
      const schemaFields = collectSchemaIndexFields(
        this.database.models[schemaName].originalSchema,
      );
      const existing = await this.database.getIndexes(schemaName);
      const existingNames = collectExistingIndexNames(existing);
      const toCreate = schemaIndexes
        .map(index =>
          ensureIndexName(
            canonicalizeDeclaredIndexFields(index, schemaFields),
            collectionName,
          ),
        )
        .filter(index => {
          const name = resolveIndexName(index);
          return !name || !existingNames.has(name);
        });
      if (toCreate.length === 0) continue;
      await this.database.createIndexes(schemaName, toCreate, ADMIN_INDEX_CALLER, {
        privileged: false,
      });
    }
    return 'Indexes imported successfully';
  }

  private async findDeclaredSchemaById(id: string) {
    const requestedSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findOne({ _id: id });
    if (isNil(requestedSchema)) {
      throw new ModuleError(errors.SCHEMA_NOT_FOUND);
    }
    return requestedSchema;
  }

  async checkRequestedSchema(id: string) {
    const requestedSchema = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findOne({
        $and: [{ 'modelOptions.conduit.cms': { $exists: true } }, { _id: id }],
      });
    if (isNil(requestedSchema)) {
      throw new ModuleError(errors.CMS_SCHEMA_NOT_FOUND);
    }
    return requestedSchema;
  }

  private async retrieveSchemasByIds(ids: string[]) {
    if (ids.length === 0) {
      // array check is required
      throw new ModuleError({
        ...errors.SCHEMA_IDS_REQUIRED,
        message: 'Argument ids is required and must be a non-empty array!',
      });
    }

    const requestedSchemas = await this.database
      .getSchemaModel('_DeclaredSchema')
      .model.findMany({
        $and: [{ 'modelOptions.conduit.cms': { $exists: true } }, { _id: { $in: ids } }],
      });
    if (!requestedSchemas || requestedSchemas.length === 0) {
      throw new ModuleError(errors.SCHEMA_IDS_INVALID);
    }
    return requestedSchemas;
  }
}

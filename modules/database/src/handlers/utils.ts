import { Schema } from '../interfaces/index.js';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';

export function constructSortObj(sort: string[]) {
  const sortObj: { [field: string]: -1 | 1 } = {};
  sort.forEach((sortVal: string) => {
    sortVal = sortVal.trim();
    if (sortVal === '') return;
    if (sortVal.startsWith('-')) {
      const field = sortVal.substring(1);
      if (field !== '') sortObj[field] = -1;
    } else {
      sortObj[sortVal] = 1;
    }
  });
  return sortObj;
}

const ALWAYS_SORTABLE_FIELDS = new Set(['_id', 'createdAt', 'updatedAt']);

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a field is left out of reads, which lists can declare on their items. */
export function isHidden(field: unknown): boolean {
  if (Array.isArray(field)) return isHidden(field[0]);
  if (!isPlainObject(field)) return false;
  return field.select === false || (Array.isArray(field.type) && isHidden(field.type));
}

function resolveSortField(fields: Record<string, unknown>, path: string[]): boolean {
  const [head, ...rest] = path;
  if (!Object.prototype.hasOwnProperty.call(fields, head)) return false;
  let field: unknown = fields[head];
  if (isHidden(field)) return false;
  if (Array.isArray(field)) field = field[0];
  if (rest.length === 0) return true;
  if (!isPlainObject(field)) return false;
  // a bare sub-field map or `{ type: { ...subFields } }`
  const nested = isPlainObject(field.type) ? field.type : field;
  return resolveSortField(nested, rest);
}

export function assertSortableFields(
  sort: { [field: string]: -1 | 1 } | undefined,
  fields: Record<string, unknown>,
) {
  if (!sort) return;
  for (const key of Object.keys(sort)) {
    if (ALWAYS_SORTABLE_FIELDS.has(key)) continue;
    if (!resolveSortField(fields, key.split('.'))) {
      throw new ModuleError({
        ...errors.SORT_INVALID,
        message: `Cannot sort by '${key}'`,
      });
    }
  }
}

export function parseSortParam(sort: string) {
  return constructSortObj(sort.split(' '));
}

export async function documentPermissionCheck(
  grpcSdk: ConduitGrpcSdk,
  operation: 'create' | 'edit' | 'delete' | 'read',
  userId: string,
  model: Schema,
  documentId: string,
  scope?: string,
) {
  if (
    operation === 'create' ||
    !model.originalSchema.modelOptions.conduit.authorization?.enabled
  ) {
    return;
  }
  const authzOnline = grpcSdk.isAvailable('authorization');
  if (!authzOnline) {
    throw new ModuleError(errors.SCHEMA_AUTHORIZATION_UNAVAILABLE);
  }
  const authz = grpcSdk.authorization;

  if (scope) {
    let permission = await authz?.can({
      subject: `User:${userId}`,
      actions: [operation],
      resource: scope,
    })!;
    if (!permission.allow) {
      throw new ModuleError(errors.RESOURCE_ACCESS_DENIED);
    }
    permission = await authz?.can({
      subject: scope,
      actions: [operation],
      resource: `${model.originalSchema.name}:${documentId}`,
    })!;
    if (!permission.allow) {
      throw new ModuleError(errors.RESOURCE_ACCESS_DENIED);
    }
  } else {
    const permission = await authz?.can({
      subject: `User:${userId}`,
      actions: [operation],
      resource: `${model.originalSchema.name}:${documentId}`,
    })!;
    if (!permission.allow) {
      throw new ModuleError(errors.RESOURCE_ACCESS_DENIED);
    }
  }
}

export async function collectionPermissionCheck(
  grpcSdk: ConduitGrpcSdk,
  operation: 'edit' | 'delete' | 'read',
  userId: string,
  model: Schema,
  skip: number,
  limit: number,
  scope?: string,
) {
  if (!model.originalSchema.modelOptions.conduit.authorization?.enabled) {
    return;
  }
  const authzOnline = grpcSdk.isAvailable('authorization');
  if (!authzOnline) {
    throw new ModuleError(errors.SCHEMA_AUTHORIZATION_UNAVAILABLE);
  }
  const authz = grpcSdk.authorization;

  if (scope) {
    const permission = await authz?.can({
      subject: `User:${userId}`,
      actions: [operation],
      resource: scope,
    })!;
    if (!permission.allow) {
      throw new ModuleError(errors.RESOURCE_ACCESS_DENIED);
    }
    return authz!.getAllowedResources({
      subject: scope,
      action: operation,
      resourceType: model.originalSchema.name,
      skip,
      limit,
    });
  } else {
    return authz!.getAllowedResources({
      subject: `User:${userId}`,
      action: operation,
      resourceType: model.originalSchema.name,
      skip,
      limit,
    });
  }
}

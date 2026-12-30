//can be used both for relation checks and permission checks
import { ModuleError } from '@conduitplatform/module-tools';
import { ObjectIndex } from '../models/index.js';
import { errors } from '../errors.js';

export const PERMISSION_ACTION_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;

export function hasResourceIdentifier(value: string) {
  return value.includes(':');
}

export function assertPermissionAction(action: string) {
  if (!PERMISSION_ACTION_PATTERN.test(action)) {
    throw new ModuleError(errors.INVALID_PERMISSION_ACTION);
  }
}

export function assertDistinctResources(subject: string, object: string) {
  if (subject === object) {
    throw new ModuleError(errors.SUBJECT_AND_OBJECT_IDENTICAL);
  }
}

export const checkRelation = (subject: string, relation: string, object: string) => {
  if (!hasResourceIdentifier(subject)) {
    throw new ModuleError({
      ...errors.INVALID_RESOURCE_IDENTIFIER,
      message: 'Subject must be a valid resource identifier',
    });
  }
  if (!hasResourceIdentifier(object)) {
    throw new ModuleError({
      ...errors.INVALID_RESOURCE_IDENTIFIER,
      message: 'Object must be a valid resource identifier',
    });
  }
  if (!/^[a-zA-Z]+$/.test(relation)) {
    throw new ModuleError(errors.INVALID_RELATION_NAME);
  }
  assertDistinctResources(subject, object);
};

/** Validates subject/action/object for permission checks (allows subject === object for self-access). */
export const checkPermissionTuple = (subject: string, action: string, object: string) => {
  if (!hasResourceIdentifier(subject)) {
    throw new ModuleError({
      ...errors.INVALID_RESOURCE_IDENTIFIER,
      message: 'Subject must be a valid resource identifier',
    });
  }
  if (!hasResourceIdentifier(object)) {
    throw new ModuleError({
      ...errors.INVALID_RESOURCE_IDENTIFIER,
      message: 'Object must be a valid resource identifier',
    });
  }
  assertPermissionAction(action);
};

/** Escape a string for use inside a RegExp literal (e.g. $regex in Mongo). */
export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export const computeRelationTuple = (
  subject: string,
  relation: string,
  object: string,
) => {
  return `${subject}#${relation}@${object}`;
};

/** The type and the id of a resource. The id can have a `:` or `#` itself. */
export const splitResource = (resource: string): [string, string] => {
  const [type] = resource.split(':', 1);
  return [type, resource.slice(type.length + 1)];
};

export const typeOf = (resource: string) => splitResource(resource)[0];

/** Whether an id has a `:` or `#`. Versions up to 0.17.0-alpha.14 cut it there. */
export const hasSeparator = (resource: string) => /[:#]/.test(splitResource(resource)[1]);

/** The parts of a stored relation, or permission. Its resources can have a `#` in their ids. */
export const parseRelationTuple = (tuple: string) => {
  const [, subject = '', relation = '', object = ''] =
    tuple.match(/^(.*?)#([^#@]*)@([^:#@]+:.*)$/s) ??
    tuple.match(/^(.*?)#([^#@]*)@(.*)$/s) ??
    [];
  return { subject, relation, object };
};

/** Whether a tuple reads as more than one relation, as with `User:a#owner@Doc:b` for an id. */
export const isAmbiguous = (tuple: string) =>
  (tuple.match(/#[^#@]*@[^:#@]+:/g) ?? []).length > 1;

/** Two relations with the same tuple would give each other's access. */
export function assertUnambiguous(tuple: string) {
  if (!isAmbiguous(tuple)) return;
  throw new ModuleError({
    ...errors.INVALID_RESOURCE_IDENTIFIER,
    message: 'The id of a subject or object must not contain a relation',
  });
}

/** `Doc:1#read` in its two parts; the second is missing in `*`. */
export const splitEntity = (entity: string): [string, string?] => {
  const end = entity.lastIndexOf('#');
  return end < 0 ? [entity] : [entity.slice(0, end), entity.slice(end + 1)];
};

export const computePermissionTuple = (
  subject: string,
  relation: string,
  object: string,
) => {
  return `${subject}#${relation}@${object}`;
};

/** What a relation, or permission, stores about its two sides. */
export const relationColumns = (subject: string, resource: string) => {
  const [subjectType, subjectId] = splitResource(subject);
  const [resourceType, resourceId] = splitResource(resource);
  return { subjectId, subjectType, resourceId, resourceType };
};

const entityColumns = (entity: string) => {
  if (entity === '*') return { entityId: '*', entityType: '*', relation: '*' };
  const [object, relation] = splitEntity(entity);
  const [entityType, entityId] = splitResource(object);
  return { entityId, entityType, relation };
};

export const actorIndexColumns = (subject: string, entity: string) => {
  const [subjectType, subjectId] = splitResource(subject);
  return { subjectId, subjectType, ...entityColumns(entity) };
};

export const objectIndexColumns = (subject: string, entity: string) => {
  const [resource, subjectPermission] = splitEntity(subject);
  const [subjectType, subjectId] = splitResource(resource);
  return { subjectId, subjectType, subjectPermission, ...entityColumns(entity) };
};

export const constructObjectIndex = (
  subject: string,
  permission: string,
  role: string,
  object: string,
  inheritanceTree: string[],
): Partial<ObjectIndex> => {
  const target = `${subject}#${permission}`;
  const entity = role === '*' || object === '*' ? '*' : `${object}#${role}`;
  return {
    subject: target,
    entity,
    ...objectIndexColumns(target, entity),
    inheritanceTree: inheritanceTree,
  };
};

export type SqlLiteralDialect = 'postgres' | 'mysql' | 'mariadb' | 'sqlite';

// MySQL and MariaDB also treat backslash as an escape character in string literals.
function escapeSqlLiteral(value: string, dialect: SqlLiteralDialect): string {
  if (value.includes('\0')) {
    throw new Error('SQL literal values must not contain NUL characters');
  }
  const quoted = value.replace(/'/g, "''");
  if (dialect === 'mysql' || dialect === 'mariadb') {
    return quoted.replace(/\\/g, '\\\\');
  }
  return quoted;
}

export function getPostgresAccessListQuery(
  objectTypeCollection: string,
  subject: string,
  objectType: string,
  action: string,
) {
  const s = escapeSqlLiteral(subject, 'postgres');
  const ot = escapeSqlLiteral(objectType, 'postgres');
  const a = escapeSqlLiteral(action, 'postgres');
  return `
      SELECT s.*
      FROM "${objectTypeCollection}" AS s
      WHERE CAST(s._id AS TEXT) IN (
          SELECT oi."subjectId"
          FROM "cnd_ObjectIndex" AS oi
                   INNER JOIN "cnd_ActorIndex" AS ai ON ai.entity = oi.entity
          WHERE oi."subjectType" = '${ot}'
            AND oi."subjectPermission" = '${a}'
            AND ai.subject = '${s}'
            AND oi.entity <> '*'
          UNION
          SELECT oi."subjectId"
          FROM "cnd_ObjectIndex" AS oi
          WHERE oi."subjectType" = '${ot}'
            AND oi."subjectPermission" = '${a}'
            AND oi.entity = '*'
          UNION
          SELECT p."resourceId"
          FROM "cnd_Permission" AS p
          WHERE p.subject = '${s}'
            AND p.permission = '${a}'
            AND p."resourceType" = '${ot}'
      )
  `;
}

export function getSQLAccessListQuery(
  objectTypeCollection: string,
  subject: string,
  objectType: string,
  action: string,
  dialect: SqlLiteralDialect = 'mysql',
) {
  const s = escapeSqlLiteral(subject, dialect);
  const ot = escapeSqlLiteral(objectType, dialect);
  const a = escapeSqlLiteral(action, dialect);
  return `SELECT ${objectTypeCollection}.*
          FROM ${objectTypeCollection}
          WHERE CAST(${objectTypeCollection}._id AS CHAR) IN (
              SELECT oi.subjectId
              FROM cnd_ObjectIndex AS oi
                       INNER JOIN cnd_ActorIndex AS ai ON ai.entity = oi.entity
              WHERE oi.subjectType = '${ot}'
                AND oi.subjectPermission = '${a}'
                AND ai.subject = '${s}'
                AND oi.entity <> '*'
              UNION
              SELECT oi.subjectId
              FROM cnd_ObjectIndex AS oi
              WHERE oi.subjectType = '${ot}'
                AND oi.subjectPermission = '${a}'
                AND oi.entity = '*'
              UNION
              SELECT p.resourceId
              FROM cnd_Permission AS p
              WHERE p.subject = '${s}'
                AND p.permission = '${a}'
                AND p.resourceType = '${ot}'
          )`;
}

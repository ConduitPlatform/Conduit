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

export const computePermissionTuple = (
  subject: string,
  relation: string,
  object: string,
) => {
  return `${subject}#${relation}@${object}`;
};

export const constructObjectIndex = (
  subject: string,
  permission: string,
  role: string,
  object: string,
  inheritanceTree: string[],
): Partial<ObjectIndex> => {
  const wildcard = role === '*' || object === '*';
  return {
    subject: `${subject}#${permission}`,
    subjectId: subject.split(':')[1],
    subjectType: subject.split(':')[0],
    subjectPermission: permission,
    entity: wildcard ? '*' : `${object}#${role}`,
    entityId: wildcard ? '*' : object.split(':')[1],
    entityType: wildcard ? '*' : object.split(':')[0],
    relation: wildcard ? '*' : role,
    inheritanceTree: inheritanceTree,
  };
};

export type SqlLiteralDialect = 'postgres' | 'mysql' | 'mariadb' | 'sqlite';

/**
 * Escape a value for safe literal interpolation in generated SQL views.
 * Single quotes are doubled for every dialect. MySQL and MariaDB also treat backslash
 * as an escape character inside string literals, so backslashes are doubled there.
 * Values containing NUL are rejected for every dialect.
 */
function escapeSqlLiteral(value: string, dialect: SqlLiteralDialect = 'mysql'): string {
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

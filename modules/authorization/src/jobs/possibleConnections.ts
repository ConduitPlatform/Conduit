import { IndexController } from '../controllers/index.controller.js';
import { ObjectIndex, ResourceDefinition } from '../models/index.js';
import {
  constructObjectIndex,
  objectIndexKey,
  objectIndexRowKey,
  withObjectIndexKey,
} from '../utils/index.js';
import { parseRelationTuple } from '../utils/definitions.js';
import { insertObjectIndexRows } from '../utils/objectIndexWrites.js';
import { groupBy, omit } from 'lodash-es';

export type ProcessPossibleConnectionsWorkerData = {
  object: string;
  subject: string;
  relation: string;
  relatedPermissions: { [key: string]: string[] };
  achievedPermissions: string[];
};

/**
 * Indexes `object` for the entities it gains through `subject#relation`, then pushes
 * them down to rows already inheriting from `object`. Runs inside the sandboxed
 * connection worker; kept free of SDK bootstrapping so it can be tested directly.
 * `isRepeated` if the job was started before and may have stopped halfway.
 */
export async function processPossibleConnections(
  data: ProcessPossibleConnectionsWorkerData,
  isRepeated = false,
) {
  const { object, subject, relation, relatedPermissions } = data;
  // Its removal deletes the rows.
  if (!(await IndexController.getInstance().isStored(subject, relation, object))) return;
  const subjectDefinition = await ResourceDefinition.getInstance().findOne({
    name: subject.split(':')[0],
  });
  const connectionSubjects = Object.keys(relatedPermissions).map(i => `${subject}#${i}`);
  const fetchConnections = () =>
    ObjectIndex.getInstance().findMany({ subject: { $in: connectionSubjects } });
  const rowsFromConnections = (connections: ObjectIndex[]) => {
    const rows: Partial<ObjectIndex>[] = [];
    for (const action in relatedPermissions) {
      for (const connection of connections) {
        if (connection.subjectPermission !== action) continue;
        for (const permission of relatedPermissions[action]) {
          if (isHookRow(connection)) {
            // Its entity is not `resource#relation`; carry the hook down a level.
            rows.push(
              hookRow(
                object,
                permission,
                `${connection.entityType}:${connection.entityId}`,
                connection.entityPermission,
                [
                  ...(connection.inheritanceTree ?? []),
                  `${subject}#${relation}@${object}`,
                ],
              ),
            );
            continue;
          }
          rows.push({
            ...constructObjectIndex(
              object,
              permission,
              connection.entity.split('#')[1],
              connection.entity.split('#')[0],
              [...(connection.inheritanceTree ?? []), `${subject}#${relation}@${object}`],
            ),
            // Same entity, granted through the same permission on it: keep the marker
            // so a parent that later gains entities can push them down this far too.
            ...(connection.entityPermission
              ? { entityPermission: connection.entityPermission }
              : {}),
          });
        }
      }
    }
    return rows;
  };
  const rowsFromSubjectDefinition: Partial<ObjectIndex>[] = [];
  if (subjectDefinition?.permissions) {
    const subjectPermissions = Object.keys(subjectDefinition.permissions);
    for (const action in relatedPermissions) {
      if (!subjectPermissions.includes(action)) continue;
      const roles = subjectDefinition.permissions[action];
      if (roles.length && roles.every(role => role.indexOf('->') !== -1)) {
        // `subject#action` is only inherited, so it may have no rows yet and nothing
        // here would carry its id. Leave a hook so a parent that later gives
        // `subject` entities for `action` finds `object` in its push-down.
        for (const permission of relatedPermissions[action]) {
          rowsFromSubjectDefinition.push(
            hookRow(object, permission, subject, action, [
              `${subject}#${relation}@${object}`,
            ]),
          );
        }
      }
      for (const role of roles) {
        if (role.indexOf('->') !== -1) continue;
        for (const permission of relatedPermissions[action]) {
          rowsFromSubjectDefinition.push({
            ...constructObjectIndex(object, permission, role, subject, [
              `${subject}#${relation}@${object}`,
            ]),
            entityPermission: action,
          });
        }
      }
    }
  }

  // Write before the final read: a parent job (one that just gave `subject` new
  // entities) looks for this object's rows only after writing its own. Reading the
  // connections again after our write guarantees one of the two jobs sees the other,
  // so the object cannot end up without the parent's entities.
  const connections = await fetchConnections();
  const obj = uniqueRows([
    ...rowsFromConnections(connections),
    ...rowsFromSubjectDefinition,
  ]);
  await createMissingRows(obj);
  const seenConnections = new Set(connections.map(markedKey));
  const lateConnections = (await fetchConnections()).filter(
    connection => !seenConnections.has(markedKey(connection)),
  );
  if (lateConnections.length) {
    const known = new Set(obj.flatMap(row => [markedKey(row), markedKey(unmarked(row))]));
    const lateRows = uniqueRows(rowsFromConnections(lateConnections)).filter(
      row => !known.has(markedKey(row)),
    );
    await createMissingRows(lateRows);
    obj.push(...lateRows);
  }

  await passOn(obj, isRepeated);
}

/**
 * Pushes the entities that resources just `gained` down to rows inheriting from them, and
 * from there to the rows below. Usually the first step finds all of them. But a job that
 * runs at the same time may have read a resource in between before it gained the entities,
 * and have written the row that leads further down after it was looked for here. `handled`
 * are the keys of the rows that this job has made sure of.
 */
async function passOn(
  gained: Partial<ObjectIndex>[],
  isRepeated: boolean,
  handled?: Set<string>,
) {
  const done = handled ?? new Set<string>();
  // Relations in a circle would make ever longer paths, normally to access that is stored
  // already. (Not if a resource gives another permission each time a path comes by.) They
  // are left out before anything is built, as most combinations can be such paths.
  const passable = handled ? gained.filter(row => !isCircular(row)) : gained;
  for (const rows of Object.values(groupBy(passable, typeAndPermissionOf))) {
    const { subjectType: type, subjectPermission: permission } = rows[0];
    const gainedBy = groupBy(rows, 'subjectId');
    const ids = Object.keys(gainedBy);
    for (let i = 0; i < ids.length; i += PAGE_SIZE) {
      const pages = rowsBelow(type!, permission!, ids.slice(i, i + PAGE_SIZE));
      for await (const childIndexes of pages) {
        const childObj: Partial<ObjectIndex>[] = [];
        for (const childIndex of childIndexes) {
          const object = `${type}:${childIndex.entityId}`;
          if (childIndex.subject === `${object}#${permission}`) continue;
          if (handled && isCircular(childIndex)) continue;
          const copy = omit(childIndex, ['_id', 'createdAt', 'updatedAt', '__v']);
          for (const childObject of gainedBy[childIndex.entityId]) {
            // Only skip self-references (an entity on `object` or on the child that is
            // that resource itself, possible with cyclic relations). Same-type nesting,
            // e.g. Folder in Folder, must still propagate.
            if (isSameResource(childObject, object)) continue;
            if (isSameResource(childObject, `${copy.subjectType}:${copy.subjectId}`)) {
              continue;
            }
            childObj.push({
              ...copy,
              entity: childObject.entity,
              entityId: childObject.entityId,
              entityType: childObject.entityType,
              entityPermission: childObject.entityPermission,
              relation: childObject.relation,
              // the path to `object`, then the child's own path from `object` down
              inheritanceTree: [
                ...(childObject.inheritanceTree ?? []),
                ...(copy.inheritanceTree ?? []),
              ],
            });
          }
        }
        const missing = uniqueRows(childObj).filter(
          row => !done.has(objectIndexRowKey(row)) && !(handled && isCircular(row)),
        );
        const created = await createMissingRows(missing);
        missing.forEach(row => done.add(objectIndexRowKey(row)));
        // A job that stopped halfway did not pass on what it had created.
        await passOn(isRepeated ? missing : created, isRepeated, done);
      }
    }
  }
}

const typeAndPermissionOf = (row: Partial<ObjectIndex>) =>
  `${row.subjectType}#${row.subjectPermission}`;

/**
 * Pages of the rows that inherit `permission` from the resources `ids` of a type. Most
 * resources have none, so it asks for many at once, and for fewer if that is over a page.
 */
async function* rowsBelow(
  entityType: string,
  entityPermission: string,
  ids: string[],
): AsyncGenerator<ObjectIndex[]> {
  let lastId: string | undefined;
  for (;;) {
    const rows = await ObjectIndex.getInstance().findMany(
      {
        entityType,
        entityId: ids.length > 1 ? { $in: ids } : ids[0],
        entityPermission,
        ...(lastId ? { _id: { $gt: lastId } } : {}),
      },
      undefined,
      undefined,
      PAGE_SIZE,
      ids.length > 1 ? undefined : { _id: 1 },
    );
    if (rows.length === PAGE_SIZE && ids.length > 1) {
      const half = Math.ceil(ids.length / 2);
      yield* rowsBelow(entityType, entityPermission, ids.slice(0, half));
      yield* rowsBelow(entityType, entityPermission, ids.slice(half));
      return;
    }
    if (rows.length) yield rows;
    if (rows.length < PAGE_SIZE) return;
    lastId = rows[rows.length - 1]._id;
  }
}

/** Whether the path of the row comes to the same resource twice. */
function isCircular({ inheritanceTree = [] }: Partial<ObjectIndex>) {
  const objects = inheritanceTree.map(
    tuple => parseRelationTuple(tuple)?.object ?? tuple,
  );
  return new Set(objects).size < objects.length;
}

const PAGE_SIZE = 200;

/**
 * Identity plus the `entityPermission` marker. One identity can carry several markers:
 * with `owner->read` and `owner->edit` both on `X#read`, `X#read ← Team#owner` is stored
 * once marked `read` and once marked `edit`, so a parent later granted either action
 * on the team is pushed down to X. Readers dedupe by entity, so the extra row is inert.
 */
function markedKey(row: Partial<ObjectIndex>) {
  return `${objectIndexKey(row)}|${row.entityPermission ?? ''}`;
}

const unmarked = (row: Partial<ObjectIndex>) => ({ ...row, entityPermission: '' });

/**
 * A row on `object#permission` that grants nothing and only records that the
 * permission inherits from `resource#action`. Readers match `entity` against
 * ActorIndex entities, which are always `resource#relation`; a hook's entity has no
 * `#`, so it never matches. Its `entityId`/`entityPermission` are what the push-down
 * query looks for, so the parent's entities still reach `object`.
 */
function hookRow(
  object: string,
  permission: string,
  resource: string,
  action: string,
  inheritanceTree: string[],
): Partial<ObjectIndex> {
  return {
    subject: `${object}#${permission}`,
    subjectId: object.split(':')[1],
    subjectType: object.split(':')[0],
    subjectPermission: permission,
    inheritanceTree,
    entity: `${resource}->${action}`,
    entityId: resource.split(':')[1],
    entityType: resource.split(':')[0],
    entityPermission: action,
    relation: `->${action}`,
  };
}

/** Role names never start with `->` (that is how inherited roles are parsed). */
function isHookRow(row: Partial<ObjectIndex>) {
  return !!row.relation?.startsWith('->');
}

function isSameResource(row: Partial<ObjectIndex>, resource: string) {
  const [type, id] = resource.split(':');
  return row.entityType === type && row.entityId === id;
}

/**
 * One row per identity and marker. An unmarked row is dropped when the same identity
 * also comes marked: the marker is what the child-propagation query matches on, and
 * the unmarked copy adds nothing.
 */
function uniqueRows(rows: Partial<ObjectIndex>[]) {
  const byIdentity = new Map<string, Map<string, Partial<ObjectIndex>>>();
  for (const row of rows) {
    const markers = byIdentity.get(objectIndexKey(row)) ?? new Map();
    byIdentity.set(objectIndexKey(row), markers);
    if (!markers.has(row.entityPermission ?? '')) {
      markers.set(row.entityPermission ?? '', row);
    }
  }
  const result: Partial<ObjectIndex>[] = [];
  for (const markers of byIdentity.values()) {
    if (markers.size > 1) markers.delete('');
    result.push(...markers.values());
  }
  return result;
}

/**
 * Writes the rows that do not exist yet, in batches. Every row carries its unique
 * `key` (identity plus marker), so a row two jobs insert at once is stored once: the
 * second insert is skipped by the unique index instead of creating a copy.
 *
 * A missing marker is always inserted as a new row, never written onto a stored
 * unmarked row (from before markers were kept), so no write can overwrite another
 * job's marker. The unmarked copy of an identity that is now marked is then deleted,
 * so a re-index still backfills markers.
 */
async function createMissingRows(rows: Partial<ObjectIndex>[]) {
  const created: Partial<ObjectIndex>[] = [];
  for (let i = 0; i < rows.length; i += PAGE_SIZE) {
    created.push(...(await createMissingBatch(rows.slice(i, i + PAGE_SIZE))));
  }
  return created;
}

async function createMissingBatch(rows: Partial<ObjectIndex>[]) {
  if (!rows.length) return [];
  const keyed = rows.map(withObjectIndexKey);
  // Exact lookups on the unique index; only skips the writes it can, since the
  // insert below is idempotent anyway.
  const stored = new Set(
    (
      await ObjectIndex.getInstance().findMany(
        { key: { $in: keyed.map(row => row.key) } },
        'key',
      )
    ).map(row => row.key),
  );
  const toCreate = keyed.filter(row => !stored.has(row.key));
  if (!toCreate.length) return [];
  await insertObjectIndexRows(toCreate);
  await IndexController.getInstance().removeInvalidRows(toCreate);
  const unmarkedCopies = toCreate
    .filter(row => row.entityPermission)
    .map(row => objectIndexRowKey(unmarked(row)));
  if (unmarkedCopies.length) {
    await ObjectIndex.getInstance().deleteMany({ key: { $in: unmarkedCopies } });
  }
  return toCreate;
}

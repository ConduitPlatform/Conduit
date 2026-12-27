import { ObjectIndex } from '../models/index.js';

export const BATCH_SIZE = 200;

/** Same key shape as IndexController's chunked lookups: the row's identity. */
function rowKey(row: Partial<ObjectIndex>) {
  return `${row.subject}|${row.entity}|${(row.inheritanceTree ?? []).join(',')}`;
}

/**
 * Identity plus the `entityPermission` marker. One identity can carry several markers:
 * with `owner->read` and `owner->edit` both on `X#read`, `X#read ← Team#owner` is stored
 * once marked `read` and once marked `edit`. Readers dedupe by entity, so the extra row is
 * inert. Versions up to 0.17.0-alpha.14 find the rows to extend by their marker, so it is
 * kept for upgrades where both versions run.
 */
function markedKey(row: Partial<ObjectIndex>) {
  return `${rowKey(row)}|${row.entityPermission ?? ''}`;
}

/**
 * One row per identity and marker. An unmarked row is dropped when the same identity
 * also comes marked: the unmarked copy adds nothing.
 */
export function uniqueRows(rows: Partial<ObjectIndex>[]) {
  const byIdentity = new Map<string, Map<string, Partial<ObjectIndex>>>();
  for (const row of rows) {
    const markers = byIdentity.get(rowKey(row)) ?? new Map();
    byIdentity.set(rowKey(row), markers);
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

function findExisting(rows: Partial<ObjectIndex>[]) {
  return ObjectIndex.getInstance().findMany(
    {
      $and: [
        { subject: { $in: [...new Set(rows.map(i => i.subject!))] } },
        { entity: { $in: [...new Set(rows.map(i => i.entity!))] } },
      ],
    },
    { readPreference: 'primary' },
  );
}

/** The stored copies of the given rows. */
export async function findCopies(rows: Partial<ObjectIndex>[]) {
  const wanted = new Set(rows.map(rowKey));
  return (await findExisting(rows)).filter(row => wanted.has(rowKey(row)));
}

function groupByIdentity<T extends Partial<ObjectIndex>>(rows: T[]) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    groups.set(rowKey(row), [...(groups.get(rowKey(row)) ?? []), row]);
  }
  return groups;
}

/**
 * Writes the rows that do not exist yet, in batches. A stored row without a marker
 * (written before markers were kept) is upgraded in place to a missing marker instead
 * of inserting a copy, so a re-index backfills existing data. Returns the rows it wrote.
 */
export async function createMissingRows(rows: Partial<ObjectIndex>[]) {
  const created: Partial<ObjectIndex>[] = [];
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    created.push(...(await createMissingBatch(rows.slice(i, i + BATCH_SIZE))));
  }
  return created;
}

async function createMissingBatch(rows: Partial<ObjectIndex>[]) {
  const existing = groupByIdentity(await findExisting(rows));
  const toCreate: Partial<ObjectIndex>[] = [];
  const toMark = new Map<string, string[]>();
  const touched: Partial<ObjectIndex>[] = [];
  for (const [identity, computed] of groupByIdentity(rows)) {
    const found = existing.get(identity) ?? [];
    const storedMarkers = new Set(found.map(i => i.entityPermission ?? ''));
    const unmarked = found
      .filter(i => !i.entityPermission)
      .sort((a, b) => (String(a._id) < String(b._id) ? -1 : 1));
    for (const row of computed) {
      const marker = row.entityPermission ?? '';
      if (!marker) {
        if (!found.length) toCreate.push(row);
        continue;
      }
      if (storedMarkers.has(marker)) continue;
      const spare = unmarked.shift();
      if (spare) {
        toMark.set(marker, [...(toMark.get(marker) ?? []), spare._id]);
      } else {
        toCreate.push(row);
      }
      touched.push(row);
    }
  }
  for (const [entityPermission, ids] of toMark) {
    await ObjectIndex.getInstance().updateMany(
      { _id: { $in: ids } },
      { entityPermission },
    );
  }
  if (toCreate.length) {
    await ObjectIndex.getInstance().createMany(toCreate);
  }
  touched.push(...toCreate.filter(row => !row.entityPermission));
  if (touched.length) await removeDuplicates(touched);
  return toCreate;
}

/**
 * Two jobs can both find a row missing and both insert it (there is no unique index
 * over the inheritance tree). After writing, keep the copy with the smallest `_id` per
 * identity and marker, drop unmarked copies of an identity that is now marked, and
 * delete the rest; every racing job converges on the same survivors.
 */
async function removeDuplicates(rows: Partial<ObjectIndex>[]) {
  const stored = await findCopies(rows);
  const extra: string[] = [];
  for (const group of groupByIdentity(stored).values()) {
    const hasMarked = group.some(i => i.entityPermission);
    const keep = new Map<string, ObjectIndex>();
    for (const index of group) {
      if (hasMarked && !index.entityPermission) {
        extra.push(index._id);
        continue;
      }
      const key = markedKey(index);
      const kept = keep.get(key);
      if (!kept) {
        keep.set(key, index);
      } else if (String(index._id) < String(kept._id)) {
        extra.push(kept._id);
        keep.set(key, index);
      } else {
        extra.push(index._id);
      }
    }
  }
  if (extra.length) {
    await ObjectIndex.getInstance().deleteMany({ _id: { $in: extra } });
  }
}

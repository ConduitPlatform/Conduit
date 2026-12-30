import { UnrecoverableError } from 'bullmq';
import { ObjectIndex, Relationship, ResourceDefinition } from '../models/index.js';
import {
  computeRelationTuple,
  constructObjectIndex,
  hasSeparator,
  isAmbiguous,
  parseRelationTuple,
  splitEntity,
  typeOf,
} from './index.js';

export type Relation = { subject: string; relation: string; object: string };

const PAGE_SIZE = 1000;

/** The most ways between the same two resources that one relation may be part of. */
const MAX_PATHS = 10_000;

/** The most ways up that are held in memory at once. */
const MAX_ORIGINS = 200_000;

/** `action` on `resource` gives a permission further down, through the relations of `path`. */
type Origin = { resource: string; action: string; path: string[]; visited: string[] };

/** An origin of one of the actions that a search started with. `held` is its name. */
type Held = Origin & { held: string };

/** `permission` on `resource` follows from `action` on the subject the search started at. */
type Reached = Origin & { permission: string };

type Rows = Partial<ObjectIndex>[];

/** Not tried again: the job would fail in the same way. */
export class TooManyPathsError extends UnrecoverableError {
  constructor(resource: string) {
    super(
      `The relations around ${resource} lead to it in too many ways to index them all. ` +
        'Access that is inherited there can be missing: remove circular or redundant ' +
        'relations, then create this relation again or rebuild the index.',
    );
  }
}

/** Which definition each type has, by its name. */
export type DefinitionVersions = { [type: string]: string };

/** Resource definitions, read when they are first needed. One instance serves one job. */
export class Definitions {
  private readonly loaded = new Map<string, ResourceDefinition | undefined>();
  private complete = false;

  /**
   * The `_id` changes when a type is deleted and defined again, and `updatedAt` when an
   * import keeps the version.
   */
  static async versions(): Promise<DefinitionVersions> {
    const definitions = await ResourceDefinition.getInstance().findMany(
      {},
      {
        select: '_id name version updatedAt',
        sort: { name: 1 },
        readPreference: 'primary',
      },
    );
    return Object.fromEntries(
      definitions.map(({ _id, name, version, updatedAt }) => [
        name,
        `${_id} ${version} ${updatedAt}`,
      ]),
    );
  }

  async load(types: Iterable<string>) {
    const missing = [...new Set(types)].filter(type => !this.has(type));
    if (!missing.length || this.complete) return;
    const found = await this.read({ name: { $in: missing } });
    for (const type of missing) {
      this.loaded.set(
        type,
        found.find(definition => definition.name === type),
      );
    }
  }

  private read(query: Record<string, unknown>) {
    return ResourceDefinition.getInstance().findMany(query, {
      select: 'name relations permissions',
      readPreference: 'primary',
    });
  }

  has(type: string) {
    return this.loaded.has(type);
  }

  isDefined(type: string) {
    return !!this.loaded.get(type);
  }

  permissionsOf(type: string) {
    return Object.keys(this.loaded.get(type)?.permissions ?? {});
  }

  /** The roles that have `action` on the resources of a type. */
  roles(type: string, action: string): string[] {
    return this.loaded.get(type)?.permissions?.[action] ?? [];
  }

  /** The actions that a type gives to one of its own relations. */
  actionsOf(type: string, role: string) {
    return this.permissionsOf(type).filter(action =>
      this.roles(type, action).includes(role),
    );
  }

  /** The actions on the subject of a relation that give `action` on its resource. */
  passedOn(type: string, action: string, relation: string) {
    return this.roles(type, action)
      .map(role => role.split('->'))
      .filter(([related, inherited]) => inherited && related === relation)
      .map(([, inherited]) => inherited);
  }

  /** The types a relation is declared for that have none of the actions. */
  async subjectTypesWithout(actions: string[], type: string, relations: string[]) {
    const declared = this.loaded.get(type)?.relations ?? {};
    let types = [...new Set(relations.flatMap(relation => declared[relation] ?? []))];
    if (types.includes('*')) {
      // A type that is defined, or gets an action, later on has its relations indexed then.
      if (!this.complete) {
        for (const definition of await this.read({})) {
          if (!this.has(definition.name)) this.loaded.set(definition.name, definition);
        }
        this.complete = true;
      }
      types = [...this.loaded.keys()];
    }
    await this.load(types);
    return types.filter(subjectType =>
      actions.every(action => !this.roles(subjectType, action).length),
    );
  }

  /** What a relation to a resource passes on: [action on the subject, permission]. */
  inherited(type: string, relation: string) {
    return this.permissionsOf(type).flatMap(permission =>
      this.passedOn(type, permission, relation).map(action => ({ action, permission })),
    );
  }
}

/**
 * Whether a row has `Page:1#*` where `*` belongs. Versions up to 0.17.0-alpha.14 wrote it for
 * what is inherited from a public resource without relations, and nobody has access by it.
 */
const isMiswrittenPublic = ({ entity }: Partial<ObjectIndex>) => entity!.endsWith('#*');

/**
 * Whether the definitions give what a row says, if its relations are stored: follows them
 * from the entity to the subject. Undefined if they do not lead there. Such rows give no
 * access, or were stored by an earlier version without the start of their path. Also
 * undefined if a relation of the path can be read in two ways, or everyone is written wrong.
 */
export function isGiven(row: Partial<ObjectIndex>, definitions: Definitions) {
  const [target, permission] = splitEntity(row.subject!);
  const [entity, role = '*'] = splitEntity(row.entity!);
  if (row.inheritanceTree?.some(isAmbiguous) || isMiswrittenPublic(row)) return undefined;
  const path = (row.inheritanceTree ?? []).map(parseRelationTuple);
  let holder = path[0]?.subject ?? target;
  if (entity !== '*' && entity !== holder) return undefined;
  let held = definitions.actionsOf(typeOf(holder), role);
  for (const { subject, relation, object } of path) {
    if (subject !== holder) return undefined;
    held = definitions
      .inherited(typeOf(object), relation)
      .filter(({ action }) => held.includes(action))
      .map(({ permission: passedOn }) => passedOn);
    holder = object;
  }
  return holder === target ? held.includes(permission!) : undefined;
}

/** Those of the rows that the definitions, as they are stored now, do not give. */
export async function outdatedOf<T extends Partial<ObjectIndex>>(rows: T[]) {
  const definitions = await definitionsOf(rows);
  return rows.filter(row => isGiven(row, definitions) === false);
}

/**
 * Those of the rows whose path does not lead from the entity to the subject, and has an id
 * that earlier versions cut: they took one such resource for another. Some of these rows
 * give valid access, so the right ones have to be there before they are deleted. Also those
 * that should give access to everyone but do not: they tell where such a row is missing.
 */
export async function misledOf<T extends Partial<ObjectIndex>>(rows: T[]) {
  const suspects = rows.filter(row => {
    const { inheritanceTree: path = [] } = row;
    if (path.some(isAmbiguous)) return false;
    const resources = path.map(parseRelationTuple).flatMap(r => [r.subject, r.object]);
    return isMiswrittenPublic(row) || resources.some(hasSeparator);
  });
  if (!suspects.length) return suspects;
  const definitions = await definitionsOf(suspects);
  return suspects.filter(row => isGiven(row, definitions) === undefined);
}

async function definitionsOf(rows: Partial<ObjectIndex>[]) {
  const definitions = new Definitions();
  await definitions.load(
    rows.flatMap(({ subject, inheritanceTree }) => [
      typeOf(subject!),
      ...(inheritanceTree ?? []).flatMap(tuple => {
        const relation = parseRelationTuple(tuple);
        return [typeOf(relation.subject), typeOf(relation.object)];
      }),
    ]),
  );
  return definitions;
}

/**
 * The relations of the given subjects, or resources, in pages, so that no read grows with
 * the data. They are sorted by that column first, and a single value is given as a range:
 * when the order is `_id` alone, or comes down to it because the column equals one value,
 * Postgres can choose to read the whole table by primary key, waiting for a full page.
 */
export async function* relationPages(
  side: 'subject' | 'resource',
  values: string[],
  filter: Record<string, unknown> = {},
) {
  let last: Relationship | undefined;
  for (;;) {
    const from = last?.[side];
    const page: Relationship[] = await Relationship.getInstance().findMany(
      {
        ...filter,
        [side]:
          values.length === 1
            ? { $gte: from ?? values[0], $lte: values[0] }
            : { $in: values, ...(last ? { $gte: from } : {}) },
        ...(last ? { $or: [{ [side]: { $gt: from } }, { _id: { $gt: last._id } }] } : {}),
      },
      {
        select: '_id subject relation resource',
        sort: { [side]: 1, _id: 1 },
        limit: PAGE_SIZE,
        readPreference: 'primary',
      },
    );
    if (page.length) yield page;
    if (page.length < PAGE_SIZE) return;
    last = page[page.length - 1];
  }
}

function groupByResource<T extends Origin>(origins: T[]) {
  const groups = new Map<string, T[]>();
  for (const origin of origins) {
    const group = groups.get(origin.resource);
    if (group) group.push(origin);
    else groups.set(origin.resource, [origin]);
  }
  return groups;
}

/** Counts per key, and gives the new count. */
function add(counts: Map<string, number>, key: string) {
  const total = (counts.get(key) ?? 0) + 1;
  counts.set(key, total);
  return total;
}

/**
 * Keeps the origins that a subject can hold directly, and groups those that inherit by the
 * type of their resource: one read is enough for all resources of a type.
 */
function keepAndGroup(
  level: Held[],
  origins: Map<string, Origin[]>,
  definitions: Definitions,
) {
  const byType = new Map<string, { below: Held[]; relations: Set<string> }>();
  for (const origin of level) {
    const type = typeOf(origin.resource);
    const roles = definitions.roles(type, origin.action);
    if (roles.some(role => !role.includes('->'))) {
      const found = origins.get(origin.held);
      if (found) found.push(origin);
      else origins.set(origin.held, [origin]);
    }
    const inherited = roles.filter(role => role.includes('->'));
    if (!inherited.length) continue;
    const read = byType.get(type) ?? { below: [], relations: new Set() };
    byType.set(type, read);
    read.below.push(origin);
    for (const role of inherited) read.relations.add(role.split('->')[0]);
  }
  return byType;
}

/** The relations of any number of resources, with a limited number of them in each read. */
async function* pagesInParts(resources: string[], filter: Record<string, unknown>) {
  for (let i = 0; i < resources.length; i += PAGE_SIZE) {
    yield* relationPages('resource', resources.slice(i, i + PAGE_SIZE), filter);
  }
}

/** Walks up: every way in which a subject comes to hold each of the actions, by its name. */
async function findOrigins(
  starts: Pick<Held, 'resource' | 'action' | 'held'>[],
  definitions: Definitions,
) {
  const origins = new Map<string, Origin[]>();
  const paths = new Map<string, number>();
  let total = 0;
  let mostPaths = 1;
  let level: Held[] = starts.map(start => ({
    ...start,
    path: [],
    visited: [`${start.resource}#${start.action}`],
  }));
  while (level.length) {
    const byType = keepAndGroup(level, origins, definitions);
    level = [];
    for (const [type, { below, relations: names }] of byType) {
      const relations = [...names];
      const wanted = below.flatMap(({ action }) =>
        relations.flatMap(relation => definitions.passedOn(type, action, relation)),
      );
      // Often users, of whom there can be many. A stored relation may have a type that its
      // definition no longer lists, so the types to leave out are named, not those to read.
      const without = await definitions.subjectTypesWithout(
        [...new Set(wanted)],
        type,
        relations,
      );
      const byResource = groupByResource(below);
      const pages = pagesInParts([...byResource.keys()], {
        relation: { $in: relations },
        ...(without.length ? { subjectType: { $nin: without } } : {}),
      });
      for await (const page of pages) {
        await definitions.load(page.map(({ subject }) => typeOf(subject)));
        for (const { subject, relation, resource: object } of page) {
          const tuple = computeRelationTuple(subject, relation, object);
          // Two permissions can give each other. The actions along a path are not part of
          // a row, so of the ways that differ in them alone one is enough.
          const found = new Set<string>();
          // a database may find ids that differ in case: not asked for
          for (const origin of byResource.get(object) ?? []) {
            for (const action of definitions.passedOn(type, origin.action, relation)) {
              const step = `${subject}#${action}`;
              if (!definitions.roles(typeOf(subject), action).length) continue;
              // going round in a circle gives nothing that the shorter way does not
              if (origin.visited.includes(step)) continue;
              const way = JSON.stringify([origin.held, action, origin.path]);
              if (found.has(way)) continue;
              found.add(way);
              mostPaths = Math.max(mostPaths, add(paths, `${origin.held} ${step}`));
              if (mostPaths > MAX_PATHS || ++total > MAX_ORIGINS) {
                throw new TooManyPathsError(starts[0].resource);
              }
              level.push({
                resource: subject,
                action,
                held: origin.held,
                path: [tuple, ...origin.path],
                visited: [step, ...origin.visited],
              });
            }
          }
        }
      }
    }
  }
  return { origins, mostPaths };
}

/** Walks down: every permission that follows from `reached`, page by page. */
async function* findReached(
  reached: Reached[],
  definitions: Definitions,
  count: (reached: Reached[]) => void,
): AsyncGenerator<Reached[]> {
  yield reached;
  const above = groupByResource(reached);
  const counted = new Set<string>();
  for await (const page of relationPages('subject', [...above.keys()])) {
    await definitions.load(page.map(({ resource }) => typeOf(resource)));
    let next: Reached[] = [];
    for (const { subject, relation, resource } of page) {
      // a database may find ids that differ in case: not asked for
      const parents = above.get(subject) ?? [];
      if (!counted.has(subject)) {
        counted.add(subject);
        count(parents);
      }
      const tuple = computeRelationTuple(subject, relation, resource);
      const found = new Set<string>();
      for (const { action, permission } of definitions.inherited(
        typeOf(resource),
        relation,
      )) {
        const step = `${resource}#${permission}`;
        for (const one of parents) {
          if (one.permission !== action || one.visited.includes(step)) continue;
          // as in `findOrigins`
          const way = JSON.stringify([permission, one.action, one.path]);
          if (found.has(way)) continue;
          found.add(way);
          next.push({
            resource,
            permission,
            action: one.action,
            path: [...one.path, tuple],
            visited: [...one.visited, step],
          });
        }
      }
      if (next.length < 10 * PAGE_SIZE) continue;
      yield* findReached(next, definitions, count);
      next = [];
    }
    if (next.length) yield* findReached(next, definitions, count);
  }
}

/**
 * Every ObjectIndex row whose inheritance goes through a relation, in batches.
 *
 * The rows come from the stored relations alone, never from other rows. So whichever of the
 * relations of a path is stored last, the job of that one finds the whole path: the index
 * does not depend on the order in which relations are created or their jobs run.
 */
export async function* rowsThrough(
  { subject, relation, object }: Relation,
  batchSize: number,
): AsyncGenerator<Rows> {
  const definitions = new Definitions();
  await definitions.load([typeOf(subject), typeOf(object)]);
  for (const type of [typeOf(subject), typeOf(object)]) {
    // it is being defined; the job is tried again
    if (!definitions.isDefined(type)) {
      throw new Error(`Resource type ${type} is not defined`);
    }
  }
  const inherited = definitions.inherited(typeOf(object), relation);
  const { origins, mostPaths } = await findOrigins(
    [...new Set(inherited.map(({ action }) => action))].map(action => ({
      ...{ resource: subject, action, held: action },
    })),
    definitions,
  );
  const tuple = computeRelationTuple(subject, relation, object);
  const start = inherited
    .filter(({ action }) => origins.has(action))
    .map(({ action, permission }) => ({
      resource: object,
      permission,
      action,
      path: [tuple],
      visited: [`${object}#${permission}`],
    }));
  if (!start.length) return;
  // Counted for the resources that pass something on: only through them do paths multiply.
  const paths = new Map<string, number>();
  const count = (reached: Reached[]) => {
    for (const { resource, permission, action } of reached) {
      const found = add(paths, `${action} ${resource}#${permission}`);
      if (found * mostPaths > MAX_PATHS) throw new TooManyPathsError(resource);
    }
  };
  let batch: Rows = [];
  let compared = 0;
  for await (const reached of findReached(start, definitions, count)) {
    for (const { resource, permission, action, path, visited } of reached) {
      for (const origin of origins.get(action)!) {
        // lets the instance answer other calls, and keep the lock of the job
        if (++compared % 10_000 === 0) await new Promise(setImmediate);
        if (origin.visited.some(step => visited.includes(step))) continue;
        for (const role of definitions.roles(typeOf(origin.resource), origin.action)) {
          if (role.includes('->')) continue;
          batch.push({
            ...constructObjectIndex(resource, permission, role, origin.resource, [
              ...origin.path,
              ...path,
            ]),
            entityPermission: origin.action,
          });
          if (batch.length < batchSize) continue;
          yield batch;
          batch = [];
        }
      }
    }
  }
  if (batch.length) yield batch;
}

/**
 * Every ObjectIndex row of the given resources themselves, in batches: those of their own
 * relations, and those that `rowsThrough` finds for all relations to them.
 */
export async function* rowsOf(
  resources: string[],
  batchSize: number,
): AsyncGenerator<Rows> {
  const definitions = new Definitions();
  await definitions.load(resources.map(typeOf));
  const { origins } = await findOrigins(
    resources.flatMap(resource =>
      definitions
        .permissionsOf(typeOf(resource))
        .map(action => ({ resource, action, held: `${resource}#${action}` })),
    ),
    definitions,
  );
  let batch: Rows = [];
  for (const [held, found] of origins) {
    const [target, permission] = splitEntity(held);
    for (const { resource, action, path } of found) {
      for (const role of definitions.roles(typeOf(resource), action)) {
        if (role.includes('->')) continue;
        batch.push({
          ...constructObjectIndex(target, permission!, role, resource, path),
          ...(path.length ? { entityPermission: action } : {}),
        });
        if (batch.length < batchSize) continue;
        yield batch;
        batch = [];
      }
    }
  }
  if (batch.length) yield batch;
}

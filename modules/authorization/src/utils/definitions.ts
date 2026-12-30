import { ObjectIndex, ResourceDefinition } from '../models/index.js';

type Definitions = Map<string, ResourceDefinition>;

const typeOf = (resource: string) => resource.split(':')[0];

/** `subject#relation@object`; undefined if ids with `#` or `@` leave more than one way. */
export function parseRelationTuple(tuple: string) {
  const parsed = [...tuple.matchAll(/#([a-zA-Z]+)@/g)]
    .map(({ 0: { length }, 1: relation, index }) => ({
      subject: tuple.slice(0, index),
      relation,
      object: tuple.slice(index + length),
    }))
    .filter(({ subject, object }) => [subject, object].every(id => /^[^#@:]+:/.test(id)));
  return parsed.length === 1 ? parsed[0] : undefined;
}

export async function readDefinitions(): Promise<Definitions> {
  const definitions = await ResourceDefinition.getInstance().findMany({});
  return new Map(definitions.map(definition => [definition.name, definition]));
}

/**
 * Whether the definitions give what an ObjectIndex row says, if its relations are stored:
 * follows them from the entity along the path to the subject. Versions before 0.16.34 left
 * out parts of a path. There, everything that some relation could pass on counts as given,
 * so such a row is only refused if the definitions rule it out.
 */
export function isGiven(row: Partial<ObjectIndex>, definitions: Definitions) {
  // it grants nothing (see `hookRow`)
  if (row.relation?.startsWith('->')) return true;
  const path = [];
  for (const tuple of row.inheritanceTree ?? []) {
    const relation = parseRelationTuple(tuple);
    if (!relation) return true;
    path.push(relation);
  }
  const rolesOf = (type: string, permission: string) =>
    definitions.get(type)?.permissions?.[permission] ?? [];
  const permissionsWhere = (type: string, test: (permission: string) => boolean) =>
    Object.keys(definitions.get(type)?.permissions ?? {}).filter(test);
  const inheritedBy = (type: string, permission: string) =>
    [...rolesOf(type, permission)]
      .filter(role => role.includes('->'))
      .map(role => role.split('->'));
  /** Whether relations of any kind could pass one of the actions on, over any types. */
  const canReach = (from: string, actions: string[], to: string, permission: string) => {
    const seen = new Set<string>();
    const open = [[to, permission]];
    for (const [type, wanted] of open) {
      for (const [relation, action] of inheritedBy(type, wanted)) {
        const subjects = definitions.get(type)?.relations?.[relation] ?? ['*'];
        for (const subject of subjects.includes('*') ? definitions.keys() : subjects) {
          if (subject === from && actions.includes(action)) return true;
          if (seen.has(`${subject}#${action}`)) continue;
          seen.add(`${subject}#${action}`);
          open.push([subject, action]);
        }
      }
    }
    return false;
  };

  const [target, permission] = splitAt(row.subject!);
  const [entity, role] = row.entity === '*' ? ['*', '*'] : splitAt(row.entity!);
  let holder = entity === '*' ? path[0]?.subject ?? target : entity;
  let held = permissionsWhere(typeOf(holder), p =>
    [...rolesOf(typeOf(holder), p)].includes(role),
  );
  const skipTo = (resource: string) => {
    if (resource === holder) return;
    const [from, actions] = [typeOf(holder), held];
    const to = typeOf(resource);
    held = permissionsWhere(to, p => canReach(from, actions, to, p));
    holder = resource;
  };
  for (const { subject, relation, object } of path) {
    skipTo(subject);
    held = permissionsWhere(typeOf(object), p =>
      inheritedBy(typeOf(object), p).some(
        ([related, action]) => related === relation && held.includes(action),
      ),
    );
    holder = object;
  }
  skipTo(target);
  return held.includes(permission);
}

/**
 * Whether the resource may lack a row for other access because of this one. Versions before
 * 0.16.34 left out parts of a path, and wrote no marker (`entityPermission`) on some rows.
 * Those before 0.16.36 did not store that a resource is public itself if it inherits that.
 */
export function mayHideOthers(row: Partial<ObjectIndex>, definitions: Definitions) {
  const path = (row.inheritanceTree ?? []).map(parseRelationTuple);
  const [target, permission] = splitAt(row.subject!);
  const isPublic = row.entity === '*';
  if (path.length && !row.entityPermission) return true;
  if (path.length && isPublic) {
    const roles = definitions.get(typeOf(target))?.permissions?.[permission] ?? [];
    if ([...roles].includes('*')) return true;
  }
  let holder = path[0]?.subject ?? target;
  const starts = [`${holder}#`, `${holder}->`];
  if (!isPublic && !starts.some(start => row.entity!.startsWith(start))) return true;
  for (const relation of path) {
    if (relation?.subject !== holder) return true;
    holder = relation.object;
  }
  return holder !== target;
}

export const splitAt = (value: string) => {
  const at = value.lastIndexOf('#');
  return [value.slice(0, at), value.slice(at + 1)];
};

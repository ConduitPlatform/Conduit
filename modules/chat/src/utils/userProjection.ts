import { isArray, isPlainObject, pick } from 'lodash-es';

export const DEFAULT_PUBLIC_USER_FIELDS = ['username'];

type Plain = Record<string, unknown>;

function isPopulatedDocument(value: unknown): value is Plain {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Plain;
  // ObjectId-like values are references, not populated documents
  if (candidate['_bsontype'] !== undefined) return false;
  if (typeof candidate['toHexString'] === 'function') return false;
  return isPlainObject(value);
}

/**
 * Reduces a populated user document to its `_id` plus the configured public fields.
 * Non-populated references (strings, ObjectIds, nil) are returned untouched.
 */
export function projectUser<T>(
  user: T,
  publicFields: string[] = DEFAULT_PUBLIC_USER_FIELDS,
): T {
  if (!isPopulatedDocument(user)) return user;
  return { _id: user['_id'], ...pick(user, publicFields) } as T;
}

function projectAtPath(value: unknown, path: string[], publicFields: string[]): unknown {
  if (isArray(value)) {
    return value.map(item => projectAtPath(item, path, publicFields));
  }
  if (path.length === 0) {
    return projectUser(value, publicFields);
  }
  if (!isPopulatedDocument(value)) return value;
  const [head, ...rest] = path;
  if (!(head in value)) return value;
  return { ...value, [head]: projectAtPath(value[head], rest, publicFields) };
}

/**
 * Projects every populated user found at the given (dot separated) paths of a document
 * or a list of documents, e.g. `['participants', 'room.participants']`.
 * Arrays are traversed transparently; the input is not mutated.
 */
export function projectUsers<T>(
  documents: T,
  userPaths: string[],
  publicFields: string[] = DEFAULT_PUBLIC_USER_FIELDS,
): T {
  let result: unknown = documents;
  for (const path of userPaths) {
    result = projectAtPath(result, path.split('.'), publicFields);
  }
  return result as T;
}

export const ROOM_USER_PATHS = ['participants', 'creator'];
export const MESSAGE_USER_PATHS = [
  'senderUser',
  'readBy',
  'room.participants',
  'room.creator',
];
export const INVITATION_USER_PATHS = ['sender', 'receiver'];

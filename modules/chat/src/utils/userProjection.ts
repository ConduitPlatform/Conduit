import { isArray, isPlainObject, pick } from 'lodash-es';

type Plain = Record<string, unknown>;

function isPopulatedDocument(value: unknown): value is Plain {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Plain;
  if (candidate['_bsontype'] !== undefined) return false;
  if (typeof candidate['toHexString'] === 'function') return false;
  return isPlainObject(value);
}

export function projectUser<T>(user: T, publicFields: string[]): T {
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

export function projectUsers<T>(
  documents: T,
  userPaths: string[],
  publicFields: string[],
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

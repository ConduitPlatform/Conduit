import { hasConduitCode, Indexable, isGrpcStatusError } from '@conduitplatform/grpc-sdk';
import { ConfigController, ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import { normalizeFolderPath } from '../utils/index.js';
import { SYSTEM_FILE_OWNER } from '../constants/owner.js';

export const RELATION_PAGE_SIZE = 100;

export function isAuthzEnabled(): boolean {
  return ConfigController.getInstance().config.authorization?.enabled === true;
}

export { SYSTEM_FILE_OWNER };

export interface FileOwnershipConfig {
  enforceFileOwnership?: boolean;
  legacyUnownedFileAccess?: string;
  privateFileReadAccess?: string;
}

export type UnmanagedFileAction = 'read' | 'edit' | 'delete';

function ownerId(owner: unknown): string | undefined {
  if (owner === null || owner === undefined) return undefined;
  if (typeof owner === 'object') {
    const id = (owner as { _id?: unknown })._id;
    return id === undefined || id === null ? String(owner) : String(id);
  }
  const value = String(owner);
  return value.length > 0 ? value : undefined;
}

/**
 * Decides private file access for a user when authorization is disabled.
 * - The owner may do everything.
 * - Other users may read a user-owned file when `privateFileReadAccess` is
 *   `authenticated` (the default); they never update or delete it.
 * - Files owned by the system (created without a user) are not client accessible.
 * - Files without an owner (created before ownership was recorded) are read-only for
 *   clients and follow `legacyUnownedFileAccess`.
 */
export function canAccessUnmanagedFile(
  file: { owner?: unknown },
  userId: string,
  cfg: FileOwnershipConfig = {},
  action: UnmanagedFileAction = 'read',
): boolean {
  if (cfg.enforceFileOwnership === false) {
    return true;
  }
  const owner = ownerId(file.owner);
  if (owner === undefined) {
    return action === 'read' && cfg.legacyUnownedFileAccess !== 'deny';
  }
  if (owner === SYSTEM_FILE_OWNER) {
    return false;
  }
  if (owner === userId) {
    return true;
  }
  return action === 'read' && cfg.privateFileReadAccess !== 'owner';
}

export function defaultContainerName(): string {
  return ConfigController.getInstance().config.defaultContainer as string;
}

export function isDefaultContainer(name: string): boolean {
  return name === defaultContainerName();
}

export function personalFolderName(userId: string): string {
  return normalizeFolderPath(`cnd_${userId}`);
}

export function resolveClientFolder(
  folderParam: string | undefined,
  userId: string,
): string {
  if (folderParam == null || folderParam.trim() === '') {
    return personalFolderName(userId);
  }
  return normalizeFolderPath(folderParam);
}

export function parsePersonalFolderOwner(folder: string): string | undefined {
  const match = /^cnd_([^/]+)\//.exec(folder);
  return match?.[1];
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function folderPrefixRegex(folderName: string): { $regex: string } {
  return { $regex: `^${escapeRegex(folderName)}` };
}

export function isUsableSubject(subject?: string | null): subject is string {
  return typeof subject === 'string' && subject.length > 0;
}

export function resolveFileId(request: Indexable): string | undefined {
  const id = request.params?.id ?? request.urlParams?.id;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

/** The file id of the request; a missing id is rejected instead of matching any file. */
export function requireFileId(request: Indexable): string {
  const id = resolveFileId(request);
  if (!id) {
    throw new ModuleError(errors.INVALID_FILE_ID);
  }
  return id;
}

export function resolveScope(request: Indexable): string | undefined {
  const scope = request.queryParams?.scope ?? request.params?.scope;
  return typeof scope === 'string' && scope.length > 0 ? scope : undefined;
}

export function resolveUserId(request: Indexable): string | undefined {
  const id = request.context?.user?._id;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

export function actorSubject(
  request: Indexable,
  verifiedScope?: string,
): string | undefined {
  if (isUsableSubject(verifiedScope)) return verifiedScope;
  const userId = resolveUserId(request);
  return userId ? `User:${userId}` : undefined;
}

export function rethrowGrpcOrInternal(
  error: unknown,
  fallback = 'Something went wrong',
): never {
  if (isGrpcStatusError(error)) {
    throw error;
  }
  const raw = error instanceof Error ? error.message : undefined;
  throw new ModuleError(errors.STORAGE_OPERATION_FAILED, raw ?? fallback);
}

export function isMissingRelationError(error: unknown): boolean {
  if (hasConduitCode(error, 'RELATION_NOT_FOUND')) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes('No relations found') || message.includes('Relation does not exist')
  );
}

export async function ignoreMissingRelation<T>(
  work: () => Promise<T>,
): Promise<T | void> {
  try {
    return await work();
  } catch (error) {
    if (isMissingRelationError(error)) {
      return;
    }
    throw error;
  }
}

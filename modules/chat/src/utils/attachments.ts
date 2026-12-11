import { ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';

const MAX_MESSAGE_FILES = 20;

interface StorageLike {
  getFile(id: string, userId?: string): Promise<unknown>;
}

export async function assertFilesAccessible(
  storage: StorageLike | null | undefined,
  files: unknown,
  userId: string,
): Promise<void> {
  if (files === undefined || files === null) return;
  if (!Array.isArray(files)) throw new ModuleError(errors.MESSAGE_FILES_INVALID);
  if (files.length === 0) return;
  if (files.length > MAX_MESSAGE_FILES || files.some(f => typeof f !== 'string' || !f)) {
    throw new ModuleError(errors.MESSAGE_FILES_INVALID);
  }
  if (!storage) throw new ModuleError(errors.MESSAGE_FILES_NOT_ACCESSIBLE);
  for (const id of new Set<string>(files)) {
    try {
      const file = await storage.getFile(id, userId);
      if (!file) throw new Error('not found');
    } catch {
      throw new ModuleError(errors.MESSAGE_FILES_NOT_ACCESSIBLE);
    }
  }
}

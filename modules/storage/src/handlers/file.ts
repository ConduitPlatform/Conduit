import {
  ConduitGrpcSdk,
  DatabaseProvider,
  ParsedRouterRequest,
  UnparsedRouterResponse,
} from '@conduitplatform/grpc-sdk';
import { ConfigController, ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import { isNil, isString } from 'lodash-es';
import { _StorageContainer, _StorageFolder, File } from '../models/index.js';
import { IStorageProvider, UrlOptions } from '../interfaces/index.js';
import {
  _createFileUploadUrl,
  _updateFile,
  _updateFileUploadUrl,
  applyCdnHost,
  assertBase64WithinLimit,
  assertUploadSizeDeclared,
  assertValidFileName,
  normalizeFolderPath,
  resolvePublicFileAccessUrl,
  sanitizeFileForResponse,
  storeNewFile,
  validateName,
} from '../utils/index.js';
import {
  actorSubject,
  canAccessUnmanagedFile,
  isAuthzEnabled,
  isDefaultContainer,
  rethrowGrpcOrInternal,
  resolveClientFolder,
  requireFileId,
  resolveFileId,
  resolveScope,
  resolveUserId,
} from '../authz/helpers.js';
import {
  assertFolderEditAccess,
  assertNoPersonalFolderSquat,
  findOrCreateFolders,
} from '../authz/folders.js';
import {
  createFileRelations,
  deleteAllRelationsSafe,
  hasManagedRelations,
  updateFileRelations,
} from '../authz/relations.js';

export class FileHandlers {
  private readonly database: DatabaseProvider;
  private storageProvider: IStorageProvider;

  constructor(
    private readonly grpcSdk: ConduitGrpcSdk,
    storageProvider: IStorageProvider,
  ) {
    this.database = this.grpcSdk.databaseProvider!;
    _StorageContainer.getInstance(this.database);
    _StorageFolder.getInstance(this.database);
    File.getInstance(this.database);
    this.storageProvider = storageProvider;
  }

  get storage() {
    return this.storageProvider;
  }

  updateProvider(storageProvider: IStorageProvider) {
    this.storageProvider = storageProvider;
  }

  async fileAccessCheck(
    action: 'read' | 'create' | 'edit' | 'delete',
    request: ParsedRouterRequest['request'],
    file?: File,
    container?: string,
    scope?: string,
  ) {
    const userId = resolveUserId(request);
    if (!userId) {
      throw new ModuleError(errors.FILE_ACCESS_NOT_PUBLIC);
    }
    if (!isAuthzEnabled()) {
      if (action === 'create') {
        return;
      }
      if (!file) {
        throw new ModuleError(errors.FILE_NOT_FOUND);
      }
      if (action === 'read' && file.isPublic) {
        return;
      }
      if (
        !canAccessUnmanagedFile(
          file,
          userId,
          ConfigController.getInstance().config,
          action,
        )
      ) {
        throw new ModuleError({
          ...errors.FILE_ACTION_NOT_ALLOWED,
          message: `You are not allowed to ${action} this file`,
        });
      }
      return;
    }

    if (action === 'create') {
      if (container && !isDefaultContainer(container)) {
        const containerDoc = await _StorageContainer.getInstance().findOne({
          name: container,
        });
        if (!containerDoc) {
          throw new ModuleError(errors.CONTAINER_NOT_FOUND);
        }
        if (await hasManagedRelations(this.grpcSdk, `Container:${containerDoc._id}`)) {
          const allowed = await this.grpcSdk.authorization?.can({
            subject: scope ?? `User:${userId}`,
            actions: ['edit'],
            resource: `Container:${containerDoc._id}`,
          });
          if (!allowed || !allowed.allow) {
            throw new ModuleError(errors.CONTAINER_CREATE_FILE_DENIED);
          }
        }
      }
      return;
    }

    if (!file) {
      throw new ModuleError(errors.FILE_NOT_FOUND);
    }
    const allowed = await this.grpcSdk.authorization?.can({
      subject: `User:${userId}`,
      actions: [action],
      resource: `File:${file._id}`,
    });
    if (!allowed || !allowed.allow) {
      throw new ModuleError({
        ...errors.FILE_ACTION_NOT_ALLOWED,
        message: `You are not allowed to ${action} this file`,
      });
    }
  }

  async getFile(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const file = await File.getInstance().findOne({ _id: requireFileId(call.request) });
    if (isNil(file)) {
      throw new ModuleError(errors.FILE_NOT_FOUND);
    }

    if (!file.isPublic) {
      await this.fileAccessCheck('read', call.request, file);
    }
    return sanitizeFileForResponse(file);
  }

  async createFile(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { name, alias, data, container, mimeType, isPublic } = call.request.params;
    const userId = resolveUserId(call.request);
    if (!userId) {
      throw new ModuleError(errors.FILE_ACCESS_NOT_PUBLIC);
    }
    assertBase64WithinLimit(data);
    const usedContainer = await this.resolveClientContainer(container);
    const scope = await this.verifiedScope(call.request, userId);
    await this.fileAccessCheck('create', call.request, undefined, usedContainer, scope);
    const folder = resolveClientFolder(call.request.params.folder, userId);
    await this.prepareClientFolder(call, usedContainer, folder, isPublic, scope);
    const validatedName = await validateName(name, folder, usedContainer);
    try {
      const file = await storeNewFile(this.storageProvider, {
        name: validatedName,
        alias,
        data,
        container: usedContainer,
        folder,
        isPublic,
        mimeType,
        owner: userId,
      });
      await createFileRelations(this.grpcSdk, file, { scope, userId });
      return file;
    } catch (e) {
      rethrowGrpcOrInternal(e);
    }
  }

  async createFileUploadUrl(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { name, alias, container, size, mimeType, isPublic } = call.request.params;
    const userId = resolveUserId(call.request);
    if (!userId) {
      throw new ModuleError(errors.FILE_ACCESS_NOT_PUBLIC);
    }
    assertUploadSizeDeclared(size);
    const usedContainer = await this.resolveClientContainer(container);
    const scope = await this.verifiedScope(call.request, userId);
    await this.fileAccessCheck('create', call.request, undefined, usedContainer, scope);
    const folder = resolveClientFolder(call.request.params.folder, userId);
    await this.prepareClientFolder(call, usedContainer, folder, isPublic, scope);
    const validatedName = await validateName(name, folder, usedContainer);
    try {
      const { file, url } = await _createFileUploadUrl(this.storageProvider, {
        container: usedContainer,
        folder,
        isPublic,
        name: validatedName,
        alias,
        size,
        mimeType,
        owner: userId,
      });
      await createFileRelations(this.grpcSdk, file, { scope, userId });
      return { file, url };
    } catch (e) {
      rethrowGrpcOrInternal(e);
    }
  }

  async updateFileUploadUrl(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { alias, mimeType, size } = call.request.params;
    assertUploadSizeDeclared(size);
    const found = await File.getInstance().findOne({ _id: requireFileId(call.request) });
    if (isNil(found)) {
      throw new ModuleError(errors.FILE_NOT_FOUND);
    }
    const userId = resolveUserId(call.request);
    if (!userId) {
      throw new ModuleError(errors.FILE_ACCESS_NOT_PUBLIC);
    }
    await this.fileAccessCheck('edit', call.request, found);
    const scope = await this.verifiedScope(call.request, userId);
    const { name, folder, container } = await this.validateFilenameAndContainer(
      call,
      found,
      scope,
    );
    try {
      const result = await _updateFileUploadUrl(this.storageProvider, found, {
        name,
        alias,
        folder,
        container,
        mimeType: mimeType ?? found.mimeType,
        size,
      });
      await updateFileRelations(this.grpcSdk, found, result.file, { scope });
      return result;
    } catch (e) {
      rethrowGrpcOrInternal(e);
    }
  }

  async updateFile(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const { alias, data, mimeType } = call.request.params;
    assertBase64WithinLimit(data);
    const found = await File.getInstance().findOne({ _id: requireFileId(call.request) });
    if (isNil(found)) {
      throw new ModuleError(errors.FILE_NOT_FOUND);
    }
    const userId = resolveUserId(call.request);
    if (!userId) {
      throw new ModuleError(errors.FILE_ACCESS_NOT_PUBLIC);
    }
    await this.fileAccessCheck('edit', call.request, found);
    const scope = await this.verifiedScope(call.request, userId);
    const { name, folder, container } = await this.validateFilenameAndContainer(
      call,
      found,
      scope,
    );
    try {
      const updated = (await _updateFile(this.storageProvider, found, {
        name,
        alias,
        folder,
        container,
        data: Buffer.from(data, 'base64'),
        mimeType: mimeType ?? found.mimeType,
      })) as File;
      await updateFileRelations(this.grpcSdk, found, updated, { scope });
      return updated;
    } catch (e) {
      rethrowGrpcOrInternal(e);
    }
  }

  async deleteFile(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const id = resolveFileId(call.request);
    if (!isString(id)) {
      throw new ModuleError(errors.INVALID_FILE_ID);
    }
    try {
      const found = await File.getInstance().findOne({ _id: id });
      if (isNil(found)) {
        throw new ModuleError(errors.FILE_NOT_FOUND);
      }
      await this.fileAccessCheck('delete', call.request, found);
      const success = await this.storageProvider
        .container(found.container)
        .delete((found.folder === '/' ? '' : found.folder) + found.name);
      if (!success) {
        throw new ModuleError(errors.FILE_DELETE_FAILED);
      }
      // In this order a deletion that failed can be repeated: the file is still found, and
      // its owner keeps the access to it as long as the provider can fail.
      await deleteAllRelationsSafe(this.grpcSdk, { resource: `File:${id}` });
      await File.getInstance().deleteOne({ _id: id });
      ConduitGrpcSdk.Metrics?.decrement('files_total');
      ConduitGrpcSdk.Metrics?.decrement('storage_size_bytes_total', found.size);
      return { success: true };
    } catch (e) {
      rethrowGrpcOrInternal(e);
    }
  }

  async getFileUrl(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    try {
      const found = await File.getInstance().findOne({
        _id: requireFileId(call.request),
      });
      if (isNil(found)) {
        throw new ModuleError(errors.FILE_NOT_FOUND);
      }
      if (found.isPublic) {
        const url = await resolvePublicFileAccessUrl(this.storageProvider, found);
        if (!call.request.params.redirect) {
          return { result: url };
        }
        return { redirect: url };
      }
      await this.fileAccessCheck('read', call.request, found);
      const options: UrlOptions = {
        download: call.request.params.download ?? false,
        fileName: found.alias ?? found.name,
      };
      const rawUrl = await this.storageProvider
        .container(found.container)
        .getSignedUrl((found.folder === '/' ? '' : found.folder) + found.name, options);
      const url = applyCdnHost(rawUrl, found.container);

      if (!call.request.params.redirect) {
        return { result: url };
      }
      return { redirect: url };
    } catch (e) {
      rethrowGrpcOrInternal(e);
    }
  }

  async getFileData(call: ParsedRouterRequest): Promise<UnparsedRouterResponse> {
    const id = resolveFileId(call.request);
    if (!isString(id)) {
      throw new ModuleError(errors.INVALID_FILE_ID);
    }
    try {
      const file = await File.getInstance().findOne({ _id: id });
      if (isNil(file)) {
        throw new ModuleError(errors.FILE_NOT_FOUND);
      }
      await this.fileAccessCheck('read', call.request, file);
      let data: Buffer;
      const result = await this.storageProvider
        .container(file.container)
        .get(
          file.folder ? (file.folder === '/' ? '' : file.folder) + file.name : file.name,
        );
      if (result instanceof Error) {
        throw result;
      } else {
        data = result;
      }
      return { data: data.toString('base64') };
    } catch (e) {
      rethrowGrpcOrInternal(e);
    }
  }

  private async resolveClientContainer(container?: string): Promise<string> {
    const config = ConfigController.getInstance().config;
    const name = isNil(container) ? config.defaultContainer : container;
    const found = await _StorageContainer.getInstance().findOne({ name });
    if (!found) {
      throw new ModuleError(errors.CONTAINER_NOT_FOUND);
    }
    return name;
  }

  private async verifiedScope(
    request: ParsedRouterRequest['request'],
    userId: string,
  ): Promise<string | undefined> {
    const scope = resolveScope(request);
    if (!scope || !isAuthzEnabled()) {
      return undefined;
    }
    const allowed = await this.grpcSdk.authorization?.can({
      subject: `User:${userId}`,
      actions: ['edit'],
      resource: scope,
    });
    if (!allowed || !allowed.allow) {
      throw new ModuleError(errors.SCOPE_CREATE_FILE_DENIED);
    }
    return scope;
  }

  private async prepareClientFolder(
    call: ParsedRouterRequest,
    container: string,
    folder: string,
    isPublic?: boolean,
    scope?: string,
  ) {
    const subject = actorSubject(call.request, scope);
    if (folder !== '/') {
      const userId = resolveUserId(call.request);
      if (!userId) {
        throw new ModuleError(errors.FILE_ACCESS_NOT_PUBLIC);
      }
      await assertNoPersonalFolderSquat(this.grpcSdk, folder, userId, container);
      if (subject) {
        await assertFolderEditAccess(this.grpcSdk, container, folder, subject);
      }
    }
    await findOrCreateFolders(this.grpcSdk, this.storageProvider, folder, container, {
      isPublic,
      scope: subject,
      healUnmanaged: false,
    });
  }

  private async validateFilenameAndContainer(
    call: ParsedRouterRequest,
    file: File,
    scope?: string,
  ) {
    const { name, folder, container } = call.request.params;
    if (!isNil(name)) {
      assertValidFileName(name);
    }
    const newName = name ?? file.name;
    const newContainer = container ?? file.container;
    if (newContainer !== file.container) {
      await this.resolveClientContainer(newContainer);
      await this.fileAccessCheck('create', call.request, undefined, newContainer, scope);
    }
    const newFolder = isNil(folder) ? file.folder : normalizeFolderPath(folder);
    if (newFolder !== file.folder || newContainer !== file.container) {
      await this.prepareClientFolder(call, newContainer, newFolder, file.isPublic, scope);
    }
    const isDataUpdate =
      newName === file.name &&
      newFolder === file.folder &&
      newContainer === file.container;
    const exists = await File.getInstance().findOne({
      name: newName,
      container: newContainer,
      folder: newFolder,
    });
    if (!isDataUpdate && !isNil(exists)) {
      throw new ModuleError(errors.FILE_ALREADY_EXISTS);
    }
    return {
      name: newName,
      folder: newFolder,
      container: newContainer,
    };
  }
}

import { GetUserCommand, IAMClient } from '@aws-sdk/client-iam';
import {
  IFileParams,
  IStorageProvider,
  StorageConfig,
  UrlOptions,
} from '../interfaces/index.js';
import { isNil } from 'lodash-es';
import path from 'path';
import { File, _StorageContainer } from '../models/index.js';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { randomUUID } from 'node:crypto';
import { ConfigController, ModuleError } from '@conduitplatform/module-tools';
import { errors } from '../errors.js';
import { SYSTEM_FILE_OWNER } from '../constants/owner.js';

export async function streamToBuffer(readableStream: any): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    readableStream.on('data', (data: any) => {
      chunks.push(data instanceof Buffer ? data : Buffer.from(data));
    });
    readableStream.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    readableStream.on('error', reject);
  });
}

export async function getAwsAccountId(config: StorageConfig) {
  // when using non AWS S3 storage provider
  if (config.aws.endpoint) {
    return randomUUID();
  }
  const iamClient = new IAMClient({
    region: config.aws.region,
    credentials: {
      accessKeyId: config.aws.accessKeyId,
      secretAccessKey: config.aws.secretAccessKey,
    },
  });
  const res = await iamClient.send(new GetUserCommand({}));
  const userId = res?.User?.UserId;
  if (isNil(userId)) {
    throw new Error('Unable to get AWS account ID');
  }
  return userId;
}

function hasUnsafePathChars(value: string): boolean {
  return value.includes('\\') || value.includes('\0');
}

function hasParentSegment(value: string): boolean {
  return value.split('/').includes('..');
}

export function normalizeFolderPath(folderPath?: string) {
  if (!folderPath || folderPath.trim() === '' || folderPath.trim() === '/') return '/';
  const trimmed = folderPath.trim();
  if (hasUnsafePathChars(trimmed) || hasParentSegment(trimmed) || /^\/\//.test(trimmed)) {
    throw new ModuleError(errors.INVALID_FOLDER_PATH);
  }
  const normalized = `${path.normalize(trimmed).replace(/^\/|\/$/g, '')}/`;
  if (normalized.startsWith('/') || hasParentSegment(normalized)) {
    throw new ModuleError(errors.INVALID_FOLDER_PATH);
  }
  return normalized;
}

export function assertValidFileName(name: string) {
  if (name.includes('/') || hasUnsafePathChars(name) || name === '.' || name === '..') {
    throw new ModuleError(errors.INVALID_FILE_NAME);
  }
}

export function getNestedPaths(inputPath: string): string[] {
  const paths: string[] = [];
  const strippedPath = !inputPath.trim()
    ? ''
    : path.normalize(inputPath.trim()).replace(/^\/|\/$/g, '');
  if (strippedPath !== '') {
    const pathSegments = strippedPath.split('/');
    let currentPath = '';
    for (const segment of pathSegments) {
      currentPath = path.join(currentPath, segment);
      paths.push(`${currentPath}/`);
    }
  }
  return paths;
}

export async function deepPathHandler(
  inputPath: string,
  handler: (inputPath: string, isLast: boolean) => Promise<void>,
): Promise<void> {
  const paths = getNestedPaths(inputPath);
  for (let i = 0; i < paths.length; i++) {
    await handler(paths[i], i === paths.length - 1);
  }
}

export function buildFileUri(fileId: string): string {
  return `/storage/getFileUrl/${fileId}`;
}

export function getStorageFileKey(folder: string, name?: string): string {
  return (folder === '/' ? '' : folder) + (name ?? '');
}

type FileReferences = {
  sourceUrl?: string;
  url?: string;
  uri?: string;
};

export async function resolveFileReferences(
  storageProvider: IStorageProvider,
  params: {
    container: string;
    folder: string;
    name?: string;
    isPublic?: boolean;
    fileId: string;
  },
): Promise<FileReferences> {
  if (!params.isPublic) {
    return {};
  }

  const containerDoc = await _StorageContainer
    .getInstance()
    .findOne({ name: params.container }, { readPreference: 'primary' });
  const containerIsPublic = containerDoc?.isPublic ?? false;
  const uri = buildFileUri(params.fileId);
  const fileName = getStorageFileKey(params.folder, params.name);

  if (!containerIsPublic) {
    return { sourceUrl: '', url: '', uri };
  }

  const config = ConfigController.getInstance().config;
  if (config.provider === 'local') {
    return { sourceUrl: '', url: '', uri };
  }

  const publicUrlResult = await storageProvider
    .container(params.container)
    .getPublicUrl(fileName, true);
  if (publicUrlResult instanceof Error) {
    throw new ModuleError(errors.STORAGE_OPERATION_FAILED, publicUrlResult.message);
  }

  return {
    sourceUrl: publicUrlResult,
    url: applyCdnHost(publicUrlResult, params.container),
    uri,
  };
}

export async function resolvePublicFileAccessUrl(
  storageProvider: IStorageProvider,
  file: File,
): Promise<string> {
  const containerDoc = await _StorageContainer
    .getInstance()
    .findOne({ name: file.container }, { readPreference: 'primary' });
  const containerIsPublic = containerDoc?.isPublic ?? false;

  if (containerIsPublic && file.url) {
    return file.url;
  }

  const rawUrl = await storageProvider
    .container(file.container)
    .getSignedUrl(getStorageFileKey(file.folder, file.name), {
      download: false,
      fileName: file.alias ?? file.name,
    });
  if (rawUrl instanceof Error) {
    throw new ModuleError(errors.STORAGE_OPERATION_FAILED, rawUrl.message);
  }
  return applyCdnHost(rawUrl, file.container) ?? rawUrl;
}

export function getMaxFileSize(): number {
  const value = ConfigController.getInstance().config?.maxFileSize;
  return typeof value === 'number' && value > 0 ? value : 52428800;
}

export function assertSizeWithinLimit(bytes: number): void {
  if (bytes > getMaxFileSize()) {
    throw new ModuleError(errors.FILE_TOO_LARGE);
  }
}

export function assertDeclaredSizeWithinLimit(size?: number | null): void {
  if (typeof size === 'number') {
    assertSizeWithinLimit(size);
  }
}

/**
 * Cloud providers cannot check the size of an upload that goes straight to the bucket, so
 * their upload URLs are generated for a declared size. The local provider checks the
 * request itself.
 */
export function requiresDeclaredUploadSize(): boolean {
  const config = ConfigController.getInstance().config;
  const provider = config?.provider;
  return (
    typeof provider === 'string' &&
    provider !== 'local' &&
    typeof config?.maxFileSize === 'number' &&
    config.maxFileSize > 0
  );
}

/** The size to sign into an upload URL: declared, within `maxFileSize`, when required. */
export function assertUploadSizeDeclared(size?: number | null): void {
  assertDeclaredSizeWithinLimit(size);
  if (requiresDeclaredUploadSize() && (typeof size !== 'number' || !(size >= 0))) {
    throw new ModuleError(errors.FILE_SIZE_REQUIRED);
  }
}

/** Upper bound of the decoded size of a base64 string, without decoding it. */
export function base64DecodedSize(data: string): number {
  let padding = 0;
  if (data.endsWith('==')) padding = 2;
  else if (data.endsWith('=')) padding = 1;
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding);
}

export function assertBase64WithinLimit(data?: string | null): void {
  if (typeof data === 'string') {
    assertSizeWithinLimit(base64DecodedSize(data));
  }
}

export async function storeNewFile(
  storageProvider: IStorageProvider,
  params: IFileParams,
): Promise<File> {
  const { name, alias, data, container, folder, mimeType, isPublic, owner } = params;
  // Validate file privacy against container settings
  await validateFilePrivacy(container, isPublic);
  assertBase64WithinLimit(data as string);
  const buffer = Buffer.from(data as string, 'base64');
  const size = buffer.byteLength;
  assertSizeWithinLimit(size);
  const fileName = getStorageFileKey(folder, name);
  await storageProvider.container(container).store(fileName, buffer, isPublic);

  ConduitGrpcSdk.Metrics?.increment('files_total');
  ConduitGrpcSdk.Metrics?.increment('storage_size_bytes_total', size);
  const file = await File.getInstance().create({
    name,
    alias,
    mimeType,
    folder: folder,
    container: container,
    size,
    isPublic,
    owner: owner ?? SYSTEM_FILE_OWNER,
  });
  const refs = await resolveFileReferences(storageProvider, {
    container,
    folder,
    name,
    isPublic,
    fileId: file._id,
  });
  const storedFile =
    refs.uri || refs.url || refs.sourceUrl
      ? ((await File.getInstance().findByIdAndUpdate(file._id, refs)) as File)
      : file;
  return sanitizeFileForResponse(storedFile);
}

export async function _createFileUploadUrl(
  storageProvider: IStorageProvider,
  params: IFileParams,
): Promise<{ file: File; url: string }> {
  const { name, alias, container, folder, mimeType, isPublic, size, owner } = params;
  // Validate file privacy against container settings
  await validateFilePrivacy(container, isPublic);
  assertUploadSizeDeclared(size);
  const declaredSize = size ?? 0;
  const fileName = getStorageFileKey(folder, name);
  await storageProvider
    .container(container)
    .store(fileName, Buffer.from('PENDING UPLOAD'), isPublic);

  ConduitGrpcSdk.Metrics?.increment('files_total');
  ConduitGrpcSdk.Metrics?.increment('storage_size_bytes_total', declaredSize);
  const file = await File.getInstance().create({
    name,
    alias,
    mimeType,
    size: declaredSize,
    folder: folder,
    container: container,
    isPublic,
    owner: owner ?? SYSTEM_FILE_OWNER,
  });
  const refs = await resolveFileReferences(storageProvider, {
    container,
    folder,
    name,
    isPublic,
    fileId: file._id,
  });
  const storedFile =
    refs.uri || refs.url || refs.sourceUrl
      ? ((await File.getInstance().findByIdAndUpdate(file._id, refs)) as File)
      : file;
  const uploadUrl = (await storageProvider
    .container(container)
    .getUploadUrl(fileName, { size: declaredSize })) as string;
  return {
    file: await sanitizeFileForResponse(storedFile),
    url: uploadUrl,
  };
}

export async function _updateFile(
  storageProvider: IStorageProvider,
  file: File,
  params: IFileParams,
): Promise<File> {
  const { name, alias, data, folder, container, mimeType } = params;
  await validateFilePrivacy(container, file.isPublic);
  assertSizeWithinLimit((data as Buffer).byteLength);
  const onlyDataUpdate =
    name === file.name && folder === file.folder && container === file.container;
  await storageProvider
    .container(container)
    .store(getStorageFileKey(folder, name), data, file.isPublic);
  if (!onlyDataUpdate) {
    await storageProvider
      .container(file.container)
      .delete(getStorageFileKey(file.folder, file.name));
  }

  const refs = await resolveFileReferences(storageProvider, {
    container,
    folder,
    name,
    isPublic: file.isPublic,
    fileId: file._id,
  });

  const updatedFile = (await File.getInstance().findByIdAndUpdate(file._id, {
    name,
    alias,
    folder,
    container,
    sourceUrl: refs.sourceUrl,
    url: refs.url,
    uri: refs.uri,
    mimeType,
  })) as File;
  updateFileMetrics(file.size, (data as Buffer).byteLength);
  return sanitizeFileForResponse(updatedFile);
}

export async function _updateFileUploadUrl(
  storageProvider: IStorageProvider,
  file: File,
  params: IFileParams,
): Promise<{ file: File; url: string }> {
  const { name, alias, folder, container, mimeType, size } = params;
  await validateFilePrivacy(container, file.isPublic);
  assertUploadSizeDeclared(size);
  const refs = await resolveFileReferences(storageProvider, {
    container,
    folder,
    name,
    isPublic: file.isPublic,
    fileId: file._id,
  });
  let updatedFile;
  const onlyDataUpdate =
    name === file.name && folder === file.folder && container === file.container;
  if (onlyDataUpdate) {
    updatedFile = await File.getInstance().findByIdAndUpdate(file._id, {
      mimeType,
      alias,
      sourceUrl: refs.sourceUrl,
      url: refs.url,
      uri: refs.uri,
      ...{ size: size ?? file.size },
    });
  } else {
    await storageProvider
      .container(container)
      .store(
        getStorageFileKey(folder, name),
        Buffer.from('PENDING UPLOAD'),
        file.isPublic,
      );
    await storageProvider
      .container(file.container)
      .delete(getStorageFileKey(file.folder, file.name));

    updatedFile = await File.getInstance().findByIdAndUpdate(file._id, {
      name,
      alias,
      folder,
      container,
      sourceUrl: refs.sourceUrl,
      url: refs.url,
      uri: refs.uri,
      mimeType,
      ...{ size: size ?? file.size },
    });
  }
  if (!isNil(size)) updateFileMetrics(file.size, size!);
  const uploadUrl = (await storageProvider
    .container(container)
    .getUploadUrl(getStorageFileKey(folder, name), {
      size: size ?? file.size,
    })) as string;
  return { file: await sanitizeFileForResponse(updatedFile!), url: uploadUrl };
}

export function updateFileMetrics(currentSize: number, newSize: number) {
  const fileSizeDiff = Math.abs(currentSize - newSize);
  if (newSize > currentSize) {
    ConduitGrpcSdk.Metrics?.increment('storage_size_bytes_total', fileSizeDiff);
  } else {
    ConduitGrpcSdk.Metrics?.decrement('storage_size_bytes_total', fileSizeDiff);
  }
}

export async function validateName(
  name: string | undefined,
  folder: string,
  container: string,
) {
  if (!name) {
    return randomUUID();
  }
  assertValidFileName(name);
  const config = ConfigController.getInstance().config;
  const extension = path.extname(name);
  const escapedExtension = extension.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
  const baseName = path.basename(name, extension);
  const escapedBaseName = baseName.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
  const regexPattern = `^${escapedBaseName} \\(\\d+\\)${escapedExtension}$`;

  const count = await File.getInstance().countDocuments({
    $and: [
      { $or: [{ name }, { name: { $regex: regexPattern } }] },
      { folder: folder },
      { container: container },
    ],
  });
  if (count === 0) {
    return name;
  } else if (!config.suffixOnNameConflict) {
    throw new ModuleError(errors.FILE_ALREADY_EXISTS);
  } else {
    if (extension !== '') {
      return `${baseName} (${count})${extension}`;
    }
    return `${name} (${count})`;
  }
}

function toPrintableAscii(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^\x20-\x7E]|["\\]/g, '_');
}

function asciiDispositionFilename(name: string): string {
  const extension = path.extname(name);
  const baseName = extension ? name.slice(0, -extension.length) : name;
  const asciiBase = toPrintableAscii(baseName);
  const asciiExtension = toPrintableAscii(extension);
  if (asciiBase.length > 0) {
    return `${asciiBase}${asciiExtension}`;
  }
  if (baseName.length === 0) {
    return asciiExtension.length > 0 ? asciiExtension : 'file';
  }
  return `file${asciiExtension}`;
}

function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export const constructDispositionHeader = (
  fileName: string,
  options?: UrlOptions,
): string | undefined => {
  if (!options || (!options.download && !options.fileName)) {
    return undefined;
  }
  const disposition = options.download ? 'attachment' : 'inline';
  const displayName = options.fileName ?? fileName;
  const quotedName = asciiDispositionFilename(displayName);
  const encodedName = encodeRfc5987(displayName);
  return `${disposition}; filename="${quotedName}"; filename*=UTF-8''${encodedName}`;
};

const ACTIVE_CONTENT_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/xml',
  'application/xml',
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
  'application/ecmascript',
  'text/ecmascript',
]);

/** Content types a browser may render or execute when opened inline. */
export function isActiveContentType(mimeType?: string | null): boolean {
  if (!mimeType) return false;
  const base = mimeType.split(';')[0].trim().toLowerCase();
  return ACTIVE_CONTENT_TYPES.has(base) || base.endsWith('+xml');
}

/**
 * Like constructDispositionHeader, but active content types are always served as an
 * attachment so they are not rendered in the storage origin.
 */
export function constructServedDispositionHeader(
  fileName: string,
  mimeType: string | undefined,
  options?: UrlOptions,
): string | undefined {
  if (isActiveContentType(mimeType)) {
    return constructDispositionHeader(fileName, { ...options, download: true });
  }
  return constructDispositionHeader(fileName, options);
}

/**
 * Replaces the authority of a URL without rebuilding the path or query.
 * Only the authority is replaced (case-insensitively, whatever its spelling), so a
 * SAS query is preserved. Throws when the authority cannot be replaced.
 */
export function replaceUrlHost(url: string, cdnHost: string): string {
  if (!new URL(url).host) {
    throw new TypeError('URL has no host');
  }
  // Replace the authority as written, so mixed case and explicit default ports work.
  const replaced = url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*/i, `$1${cdnHost}`);
  if (replaced === url && !url.includes(`//${cdnHost}`)) {
    throw new TypeError('URL authority could not be replaced');
  }
  return replaced;
}

/**
 * Replaces the storage host in a URL with the configured CDN host for the container.
 * @param url The original URL from the storage provider
 * @param container The container name
 * @returns The URL with CDN host if configured, otherwise the original URL
 */
export function applyCdnHost(
  url: string | null | undefined,
  container: string,
): string | undefined {
  if (!url) return undefined;
  const config = ConfigController.getInstance().config;
  const cdnHost = config.cdnConfiguration?.[container] as string | undefined;
  if (!cdnHost) return url;

  try {
    return replaceUrlHost(url, cdnHost);
  } catch {
    // If URL parsing fails, return original URL
    return url;
  }
}

export async function validateFilePrivacy(
  containerName: string,
  isFilePublic?: boolean,
): Promise<void> {
  const container = await _StorageContainer
    .getInstance()
    .findOne({ name: containerName }, { readPreference: 'primary' });
  if (container?.isPublic && !isFilePublic) {
    throw new ModuleError(errors.PRIVATE_FILE_IN_PUBLIC_CONTAINER);
  }
}

export function stripPrivateContainerUrls<T extends Pick<File, 'url' | 'sourceUrl'>>(
  file: T,
  containerIsPublic: boolean,
): T {
  if (containerIsPublic) {
    return file;
  }
  const sanitized = { ...file };
  delete sanitized.url;
  delete sanitized.sourceUrl;
  return sanitized;
}

export interface ResponseOptions {
  /** Keep the internal `owner` field (admin responses only). */
  includeOwner?: boolean;
}

export async function sanitizeFileForResponse(
  file: File,
  options: ResponseOptions = {},
): Promise<File> {
  const [sanitized] = await sanitizeFilesForResponse([file], options);
  return sanitized;
}

export async function sanitizeFilesForResponse(
  files: File[],
  options: ResponseOptions = {},
): Promise<File[]> {
  if (files.length === 0) {
    return files;
  }

  const containerNames = [...new Set(files.map(file => file.container))];
  const containers = await _StorageContainer
    .getInstance()
    .findMany(
      { name: { $in: containerNames } },
      { select: 'name isPublic', readPreference: 'primary' },
    );
  const containerIsPublic = new Map(
    containers.map(container => [container.name, container.isPublic ?? false]),
  );

  return files.map(file => {
    const stripped = stripPrivateContainerUrls(
      file,
      containerIsPublic.get(file.container) ?? false,
    );
    if (options.includeOwner) {
      return stripped;
    }
    const { owner: _owner, ...rest } = stripped as File;
    return rest as File;
  });
}

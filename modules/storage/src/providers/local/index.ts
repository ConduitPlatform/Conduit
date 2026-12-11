import { IStorageProvider, StorageConfig, UrlOptions } from '../../interfaces/index.js';
import {
  access,
  accessSync,
  chmod,
  constants,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
  readFile,
  realpathSync,
  rmSync,
  unlink,
  writeFile,
} from 'fs';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { createServer, IncomingMessage, Server, ServerResponse } from 'http';
import { basename, dirname, extname, resolve, sep } from 'path';
import { ConduitGrpcSdk } from '@conduitplatform/grpc-sdk';
import { SIGNED_URL_EXPIRY } from '../../constants/expiry.js';
import { constructServedDispositionHeader, getMaxFileSize } from '../../utils/index.js';

const MIME_TYPES: Record<string, string> = {
  '.txt': 'text/plain',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.csv': 'text/csv',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

function getMimeType(filePath: string): string {
  return MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

function canonicalizeSignedExtraParams(params?: URLSearchParams): string {
  const canonicalParams = new URLSearchParams();
  for (const key of ['download', 'fileName'] as const) {
    const value = params?.get(key);
    if (value != null) {
      canonicalParams.set(key, value);
    }
  }
  return canonicalParams.toString();
}

export interface UploadNonceStore {
  /** Marks a nonce as used. Resolves to false when it was already used. */
  consume(nonce: string, ttlMs: number): Promise<boolean>;
  /** Makes a consumed nonce usable again (for an upload that did not complete). */
  release(nonce: string): Promise<void>;
}

class MemoryUploadNonceStore implements UploadNonceStore {
  private readonly used = new Map<string, number>();

  async consume(nonce: string, ttlMs: number): Promise<boolean> {
    const now = Date.now();
    for (const [key, expiresAt] of this.used) {
      if (expiresAt <= now) this.used.delete(key);
    }
    if (this.used.has(nonce)) return false;
    this.used.set(nonce, now + ttlMs);
    return true;
  }

  async release(nonce: string): Promise<void> {
    this.used.delete(nonce);
  }
}

function isWithinRoot(rootPath: string, targetPath: string): boolean {
  return targetPath === rootPath || targetPath.startsWith(rootPath + sep);
}

export class LocalStorage implements IStorageProvider {
  _rootStoragePath: string;
  _storagePath: string;
  _activeContainer: string;
  private _httpPort: number;
  private _httpBaseUrl: string;
  private _httpServer: Server | null = null;
  private _signingSecret: Buffer;
  private _realRoot?: string;
  private _nonceStore: UploadNonceStore = new MemoryUploadNonceStore();

  /** Replaces the single-use upload URL store (e.g. with a shared one for multiple replicas). */
  setUploadNonceStore(store: UploadNonceStore): void {
    this._nonceStore = store;
  }

  constructor(options?: StorageConfig) {
    this._activeContainer = '';
    this._rootStoragePath = options && options.local ? options.local.storagePath : '';
    this._storagePath = this._rootStoragePath;
    this._httpPort = options?.local?.httpPort ?? 3100;
    const rawBaseUrl = options?.local?.httpBaseUrl?.replace(/\/+$/, '') ?? '';
    this._httpBaseUrl = rawBaseUrl || `http://localhost:${this._httpPort}`;
    const configSecret = options?.local?.signingSecret?.trim();
    this._signingSecret = configSecret
      ? Buffer.from(configSecret, 'hex')
      : randomBytes(32);
    if (this._storagePath !== '') {
      try {
        accessSync(this._storagePath, constants.R_OK | constants.W_OK);
        ConduitGrpcSdk.Logger.log('Can read/write in ' + this._storagePath);
      } catch (err) {
        ConduitGrpcSdk.Logger.log('Can not  read/write in ' + this._storagePath);
        ConduitGrpcSdk.Logger.log('Changing permissions..');
        chmod(this._storagePath, 0o600, () => {
          ConduitGrpcSdk.Logger.log('Permissions changed');
        });
      }
      this.startHttpServer();
    }
  }

  /**
   * Serves uploads/downloads for URLs returned by getUploadUrl(), getSignedUrl()
   * and getPublicUrl(). Mirrors the presigned-URL pattern used by cloud providers,
   * but reads/writes directly against the local filesystem.
   */
  private startHttpServer(): void {
    const rootPath = resolve(this._rootStoragePath);
    const realRoot = realpathSync(rootPath);

    this._httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-ms-blob-type');
      res.setHeader('Access-Control-Max-Age', '86400');

      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        return res.end();
      }

      let url: URL;
      try {
        url = new URL(req.url ?? '/', `http://localhost:${this._httpPort}`);
      } catch {
        res.writeHead(400);
        return res.end('Bad request');
      }

      let relativePath: string;
      try {
        relativePath = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      } catch {
        res.writeHead(400);
        return res.end('Bad request');
      }
      const filePath = resolve(rootPath, relativePath);

      // Path traversal protection: resolved path must stay within rootPath
      if (!relativePath || !filePath.startsWith(rootPath + sep)) {
        res.writeHead(403);
        return res.end('Forbidden');
      }

      const sig = url.searchParams.get('sig');
      const expires = url.searchParams.get('expires');
      const hasSig = sig !== null && expires !== null;

      if (!hasSig) {
        res.writeHead(403);
        return res.end('Signature required');
      }
      const nonce = url.searchParams.get('nonce') ?? '';
      if (
        !this.verifyRequest(
          req.method!,
          relativePath,
          sig!,
          expires!,
          url.searchParams,
          nonce,
        )
      ) {
        res.writeHead(403);
        return res.end('Invalid or expired signature');
      }

      if (req.method === 'GET') {
        let realFilePath: string;
        try {
          realFilePath = realpathSync(filePath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            res.writeHead(404);
            return res.end('Not found');
          }
          res.writeHead(403);
          return res.end('Forbidden');
        }
        if (!isWithinRoot(realRoot, realFilePath)) {
          res.writeHead(403);
          return res.end('Forbidden');
        }
        const mimeType = getMimeType(filePath);
        res.setHeader('Content-Type', mimeType);
        const download = url.searchParams.get('download') === 'true';
        const fileNameParam = url.searchParams.get('fileName') ?? undefined;
        const baseName = relativePath.split('/').pop() ?? relativePath;
        const disposition = constructServedDispositionHeader(baseName, mimeType, {
          download,
          fileName: fileNameParam,
        });
        if (disposition) {
          res.setHeader('Content-Disposition', disposition);
        }
        const stream = createReadStream(realFilePath);
        stream.on('error', () => {
          if (!res.headersSent) {
            res.writeHead(500);
          }
          res.end();
        });
        stream.pipe(res);
      } else if (req.method === 'PUT') {
        const parentPath = dirname(filePath);
        try {
          mkdirSync(parentPath, { recursive: true });
        } catch {
          res.writeHead(500);
          return res.end('Failed to create directory');
        }
        let realParentPath: string;
        try {
          realParentPath = realpathSync(parentPath);
        } catch {
          res.writeHead(403);
          return res.end('Forbidden');
        }
        if (!isWithinRoot(realRoot, realParentPath)) {
          res.writeHead(403);
          return res.end('Forbidden');
        }
        const realTargetPath = resolve(realParentPath, basename(filePath));
        if (!isWithinRoot(realRoot, realTargetPath)) {
          res.writeHead(403);
          return res.end('Forbidden');
        }
        let targetExists = false;
        try {
          lstatSync(realTargetPath);
          targetExists = true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            res.writeHead(403);
            return res.end('Forbidden');
          }
        }
        if (targetExists) {
          try {
            if (!isWithinRoot(realRoot, realpathSync(realTargetPath))) {
              res.writeHead(403);
              return res.end('Forbidden');
            }
          } catch {
            res.writeHead(403);
            return res.end('Forbidden');
          }
        }
        const maxSize = getMaxFileSize();
        const declaredLength = Number(req.headers['content-length']);
        if (Number.isFinite(declaredLength) && declaredLength > maxSize) {
          res.writeHead(413, { Connection: 'close' });
          return res.end('Payload too large');
        }
        void this._nonceStore
          .consume(nonce, Math.max(0, Number(expires) - Date.now()))
          .then(fresh => {
            if (!fresh) {
              res.writeHead(403);
              return res.end('Upload URL already used');
            }
            this.receiveUpload(req, res, realTargetPath, maxSize, nonce);
          })
          .catch(() => {
            res.writeHead(500);
            res.end('Upload failed');
          });
      } else {
        res.writeHead(405);
        res.end('Method not allowed');
      }
    });

    this._httpServer.on('error', err => {
      ConduitGrpcSdk.Logger.error(
        new Error(`[LocalStorage] HTTP file server error: ${(err as Error).message}`),
      );
    });

    this._httpServer.listen(this._httpPort, () => {
      ConduitGrpcSdk.Logger.log(
        `[LocalStorage] HTTP file server listening on port ${this._httpPort}`,
      );
    });
  }

  /**
   * Streams an upload into a temporary file next to the target and moves it into
   * place once complete, enforcing the maximum file size on the received bytes.
   */
  private receiveUpload(
    req: IncomingMessage,
    res: ServerResponse,
    targetPath: string,
    maxSize: number,
    nonce: string,
  ): void {
    const tempPath = `${targetPath}.${randomBytes(8).toString('hex')}.part`;
    const writeStream = createWriteStream(tempPath);
    let received = 0;
    let finished = false;
    const abort = (code: number, message: string) => {
      if (finished) return;
      finished = true;
      req.unpipe(writeStream);
      writeStream.destroy();
      unlink(tempPath, () => undefined);
      void this._nonceStore.release(nonce);
      res.writeHead(code, { Connection: 'close' });
      res.end(message);
    };
    req.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received > maxSize) {
        abort(413, 'Payload too large');
      }
    });
    req.on('aborted', () => abort(400, 'Upload aborted'));
    req.pipe(writeStream);
    writeStream.on('finish', () => {
      if (finished) return;
      finished = true;
      try {
        renameSync(tempPath, targetPath);
      } catch (err) {
        unlink(tempPath, () => undefined);
        void this._nonceStore.release(nonce);
        res.writeHead(500);
        return res.end((err as Error).message);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true }));
    });
    writeStream.on('error', err => abort(500, err.message));
  }

  private signaturePayload(
    method: string,
    relativePath: string,
    expires: string | number,
    canonicalExtra: string,
    nonce: string,
  ): string {
    return JSON.stringify([method, relativePath, String(expires), canonicalExtra, nonce]);
  }

  private signUrl(
    relativePath: string,
    method: 'GET' | 'PUT',
    extraParams?: URLSearchParams,
    expiryMs: number = SIGNED_URL_EXPIRY,
  ): string {
    const expires = Date.now() + expiryMs;
    const canonicalExtra = canonicalizeSignedExtraParams(extraParams);
    const nonce = method === 'PUT' ? randomBytes(16).toString('hex') : '';
    const payload = this.signaturePayload(
      method,
      relativePath,
      expires,
      canonicalExtra,
      nonce,
    );
    const sig = createHmac('sha256', this._signingSecret).update(payload).digest('hex');
    const params = extraParams ?? new URLSearchParams();
    if (nonce) params.set('nonce', nonce);
    params.set('expires', expires.toString());
    params.set('sig', sig);
    return `${this._httpBaseUrl}/${relativePath}?${params.toString()}`;
  }

  private verifyRequest(
    method: string,
    relativePath: string,
    sig: string,
    expires: string,
    extraParams: URLSearchParams,
    nonce: string,
  ): boolean {
    const expiresNum = Number(expires);
    if (isNaN(expiresNum) || Date.now() > expiresNum) return false;
    if (method === 'PUT' && !nonce) return false;
    const canonicalExtra = canonicalizeSignedExtraParams(extraParams);
    const payload = this.signaturePayload(
      method,
      relativePath,
      expires,
      canonicalExtra,
      nonce,
    );
    const expected = createHmac('sha256', this._signingSecret).update(payload).digest();
    const provided = Buffer.from(sig, 'hex');
    if (expected.length !== provided.length) return false;
    return timingSafeEqual(expected, provided);
  }

  private resolvePath(key?: string): string {
    const root = resolve(this._storagePath);
    const containerPath = resolve(root, this._activeContainer);
    const target =
      key === undefined || key === this._activeContainer
        ? containerPath
        : resolve(containerPath, key);
    if (!containerPath.startsWith(root + sep) || !isWithinRoot(containerPath, target)) {
      throw new Error('Path is outside the storage root');
    }
    let existing = target;
    for (;;) {
      try {
        lstatSync(existing);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
        existing = dirname(existing);
      }
    }
    let realExisting: string;
    try {
      realExisting = realpathSync(existing);
    } catch {
      throw new Error('Path is outside the storage root');
    }
    this._realRoot ??= realpathSync(root);
    if (!isWithinRoot(this._realRoot, realExisting)) {
      throw new Error('Path is outside the storage root');
    }
    return target;
  }

  async dispose(): Promise<void> {
    if (!this._httpServer) return;
    const server = this._httpServer;
    this._httpServer = null;
    server.closeAllConnections();
    await new Promise<void>(res => {
      server.close(() => res());
    });
  }

  async getUploadUrl(fileName: string): Promise<string | Error> {
    if (!this._httpServer?.listening) {
      throw new Error('Local storage server is not running');
    }
    this.resolvePath(fileName);
    const relativePath = `${this._activeContainer}/${fileName}`;
    return this.signUrl(relativePath, 'PUT');
  }

  deleteContainer(name: string): Promise<boolean | Error> {
    return this.container(name).deleteFolder(name);
  }

  deleteFolder(name: string): Promise<boolean | Error> {
    const self = this;
    return new Promise(function (res, reject) {
      try {
        rmSync(self.resolvePath(name), { recursive: true });
        ConduitGrpcSdk.Metrics?.decrement('folders_total');
        ConduitGrpcSdk.Metrics?.decrement('containers_total');
        res(true);
      } catch (e) {
        reject(e);
      }
    });
  }

  async get(fileName: string): Promise<Buffer | Error> {
    const path = this.resolvePath(fileName);
    if (!existsSync(path)) {
      throw new Error('File does not exist');
    }
    return new Promise(function (res, reject) {
      readFile(path, function (err, data) {
        if (err) reject(err);
        else res(data);
      });
    });
  }

  async store(
    fileName: string,
    data: any,
    _isPublic?: boolean,
  ): Promise<boolean | Error> {
    const resolvedPath = this.resolvePath(fileName);
    mkdirSync(dirname(resolvedPath), { recursive: true });
    return new Promise(function (res, reject) {
      writeFile(resolvedPath, data, function (err) {
        if (err) reject(err);
        else {
          res(true);
        }
      });
    });
  }

  async createFolder(name: string): Promise<boolean | Error> {
    const containerPath = this.resolvePath();
    const path = this.resolvePath(name);
    mkdirSync(containerPath, { recursive: true });
    if (path !== containerPath) {
      mkdirSync(path, { recursive: true });
    }
    ConduitGrpcSdk.Metrics?.increment('folders_total');
    ConduitGrpcSdk.Metrics?.increment('containers_total');
    return true;
  }

  async folderExists(name: string): Promise<boolean | Error> {
    const path = this.resolvePath(name);
    return new Promise(function (res) {
      access(path, function (err) {
        if (err) res(false);
        else res(true);
      });
    });
  }

  delete(fileName: string): Promise<boolean | Error> {
    const self = this;
    return new Promise(function (res, reject) {
      unlink(self.resolvePath(fileName), function (err) {
        if (err) reject(err);
        else {
          res(true);
        }
      });
    });
  }

  exists(fileName: string): Promise<boolean | Error> {
    const self = this;
    return new Promise(function (res) {
      if (!existsSync(self.resolvePath(fileName))) {
        res(false);
      } else {
        res(true);
      }
    });
  }

  async getPublicUrl(
    fileName: string,
    _containerIsPublic?: boolean,
  ): Promise<string | Error> {
    if (!this._httpServer?.listening) {
      throw new Error('Local storage server is not running');
    }
    this.resolvePath(fileName);
    const relativePath = `${this._activeContainer}/${fileName}`;
    return this.signUrl(relativePath, 'GET');
  }

  async getSignedUrl(fileName: string, options?: UrlOptions): Promise<string | Error> {
    if (!this._httpServer?.listening) {
      throw new Error('Local storage server is not running');
    }
    this.resolvePath(fileName);
    const relativePath = `${this._activeContainer}/${fileName}`;
    const extraParams = new URLSearchParams();
    if (options?.download) extraParams.set('download', 'true');
    if (options?.fileName) extraParams.set('fileName', options.fileName);
    return this.signUrl(relativePath, 'GET', extraParams);
  }

  container(name: string): IStorageProvider {
    this._activeContainer = name;
    return this;
  }

  containerExists(name: string): Promise<boolean | Error> {
    return this.container(name).folderExists(name);
  }

  createContainer(name: string, _isPublic?: boolean): Promise<boolean | Error> {
    // Local storage serves all files through the embedded HTTP file server;
    // public/private access is enforced at the Conduit handler layer, not
    // at the storage-provider layer, so container-level ACLs don't apply here.
    this._activeContainer = name;
    return this.createFolder(name);
  }

  setContainerPublicAccess(_name: string, _isPublic: boolean): Promise<boolean | Error> {
    return Promise.resolve(true);
  }
}

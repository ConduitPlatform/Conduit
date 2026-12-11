export type UrlOptions = {
  download?: boolean;
  fileName?: string;
};

export type UploadUrlOptions = {
  /** Declared size of the upload, in bytes. */
  size?: number;
};

export interface IStorageProvider {
  store(fileName: string, data: any, isPublic?: boolean): Promise<boolean | Error>;

  /**
   * Used to create a new folder
   * @param name For the folder
   */
  createFolder(name: string): Promise<boolean | Error>;

  folderExists(name: string): Promise<boolean | Error>;

  /**
   * Used to create a new container
   * @param name For the container
   * @param isPublic Whether the container should be publicly accessible
   */
  createContainer(name: string, isPublic?: boolean): Promise<boolean | Error>;

  /**
   * Used to set the public access level of an existing container
   * @param name For the container
   * @param isPublic Whether the container should be publicly accessible
   */
  setContainerPublicAccess(name: string, isPublic: boolean): Promise<boolean | Error>;

  /**
   * Used to switch the current container.
   * Ex. storage.container('photos').file('test')
   * @param name For the container
   */
  container(name: string): IStorageProvider;

  containerExists(name: string): Promise<boolean | Error>;

  deleteContainer(name: string): Promise<boolean | Error>;

  deleteFolder(name: string): Promise<boolean | Error>;

  delete(fileName: string): Promise<boolean | Error>;

  exists(fileName: string): Promise<boolean | Error>;

  get(fileName: string, downloadPath?: string): Promise<Buffer | Error>;

  getSignedUrl(fileName: string, options?: UrlOptions): Promise<any | Error>;

  getPublicUrl(fileName: string, containerIsPublic?: boolean): Promise<string | Error>;

  /**
   * A URL the client uploads the file to. `options.size` is the declared size in bytes;
   * providers that can bind it to the signed request do so.
   */
  getUploadUrl(fileName: string, options?: UploadUrlOptions): Promise<string | Error>;

  /**
   * Releases provider resources (e.g. local HTTP file server).
   */
  dispose?(): Promise<void>;
}

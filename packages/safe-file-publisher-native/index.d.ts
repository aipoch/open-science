/** macOS only. Atomically clones a regular file into an unoccupied destination. */
export function cloneRegularFile(source: string, destination: string): Promise<void>

export function publishNoReplace(
  rootPath: string,
  relativeParentPath: string,
  sourceName: string,
  destinationName: string
): void

export type StoragePathCapabilities = {
  isRemote: boolean
  supportsHardLinks: boolean
}

export function inspectPath(path: string): StoragePathCapabilities

/** Request-scoped Windows directory binding. Never persisted or shared across workers. */
export type DirectoryLease = { readonly __directoryLease: unique symbol }

export function openDirectoryLease(path: string, dev: bigint, ino: bigint): DirectoryLease
export function closeDirectoryLease(lease: DirectoryLease): void

/** POSIX only. Retains the bound root and unlinks its contents relative to directory descriptors. */
export function clearDirectoryContents(
  path: string,
  dev: bigint,
  ino: bigint
): Promise<{ removedBytes: number; retainedEntries: number }>

export function removeAnchoredFile(
  rootPath: string,
  relativeParentPath: string,
  filename: string,
  parentDev: bigint,
  parentIno: bigint,
  fileDev: bigint,
  fileIno: bigint,
  fileSize: bigint,
  fileMtimeNs: bigint,
  quarantineName: string
): void

export function recoverAnchoredRemoval(
  rootPath: string,
  relativeParentPath: string,
  quarantineName: string,
  parentDev: bigint,
  parentIno: bigint,
  contentFilename?: string
): void

import { createHash } from 'node:crypto'
import { constants, createReadStream, createWriteStream, rmSync, type Stats } from 'node:fs'
import { open, realpath, rm, stat, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'

import { createLogger, errorLogFields } from '@aipoch/diagnostics/node'
import { parseArtifactVersionLocator } from '../../shared/artifact-version-locator'
import type { ArtifactReference, FileReference } from '../../shared/artifacts'
import { parseLiteratureAttachmentVersionReference } from '../../shared/literature-attachment-reference'
import type { GrantedLocalRoot } from '../../shared/local-fs'
import {
  createUploadVersionReference,
  MAX_UPLOAD_FILE_BYTES,
  parseUploadVersionReference,
  type PersistedUploadedAttachment
} from '../../shared/uploads'
import type { ArtifactRepository } from '../artifacts/repository'
import type { ManagedFileReadLease } from '../managed-file-versions/read-port'
import type { ManagedFileVersionService } from '../managed-file-versions/service'
import type { UploadRepository } from '../uploads/repository'
import { OS_TEMPORARY_PREFIXES, createOwnedTemporaryDirectory } from '../owned-temporary-directory'

const log = createLogger('acp-file-reference-resolver')

// Only Main can mark a Task upload reference for exact resolution.
export const exactUploadVersion = Symbol('exactUploadVersion')

// A context reset can deliver the interrupted prompt's own uploads inside provider history.
export const replayedPromptUpload = Symbol('replayedPromptUpload')

export const taskUploadReference = (
  projectId: string,
  upload: PersistedUploadedAttachment
): ArtifactReference => {
  if (!upload.versionId) throw new Error(`Task attachment ${upload.name} has no Upload Version.`)
  const reference: ArtifactReference & { [exactUploadVersion]: true } = {
    id: `upload:${upload.id}`,
    source: 'upload',
    sourceFileId: upload.id,
    versionId: upload.versionId,
    name: upload.name,
    mimeType: upload.mimeType,
    path: createUploadVersionReference(upload.versionId, {
      projectId,
      sessionId: upload.sessionId,
      fileId: upload.id
    }),
    [exactUploadVersion]: true
  }
  return reference
}

export type FileReferenceContext = {
  projectId: string
  sessionId: string
  connectionGeneration?: number
}

export type TrustedFileReferenceLease = Pick<
  ManagedFileReadLease,
  'size' | 'read' | 'readRange' | 'copyTo' | 'verifyUnchanged' | 'close'
>

export type ResolvedFileReference = {
  absolutePath: string
  uri: string
  name: string
  mimeType?: string
  size: number
  allowSkillImportReference: boolean
  sourceFileId?: string
  sourceSessionId?: string
  versionId?: string
  checksum?: string
  trustedLease?: TrustedFileReferenceLease
}

// This adapter is the deliberate extension seam for linked folders and other future file origins.
// An adapter must validate its own capability before returning an absolute path.
export type FileReferenceAdapter = {
  source: FileReference['source']
  resolve(
    context: FileReferenceContext,
    reference: FileReference
  ): Promise<Omit<ResolvedFileReference, 'uri' | 'size'>>
}

type FileReferenceResolverLifecycle = {
  resetSession: (sessionId: string) => void
  clearGeneration: (connectionGeneration: number) => void
  clear: () => void
}

// A read-only grant must not hand an Agent the user's source path. Each reference therefore gets a
// private snapshot under the OS temporary directory. The Agent may mutate that disposable snapshot,
// but the original remains outside the capability conveyed by the prompt. Random per-reference
// directories also keep asynchronous cleanup from racing a replacement Session with the same id.
class ReadOnlyLinkedFileProjection implements FileReferenceResolverLifecycle {
  private generation = 0
  private readonly sessionGenerations = new Map<string, number>()
  private readonly connectionGenerations = new Map<number, number>()
  private readonly directoriesByScope = new Map<string, Set<string>>()
  private readonly bytesByScope = new Map<string, number>()
  private readonly scopes = new Map<
    string,
    Readonly<{ connectionGeneration: number; sessionId: string }>
  >()
  private readonly pendingRemovalDirectories = new Map<string, number>()

  constructor(private readonly maxSessionBytes = MAX_UPLOAD_FILE_BYTES) {}

  async materialize(
    connectionGeneration: number,
    sessionId: string,
    sourcePath: string,
    sourceInfo: Stats,
    validateSource: () => Promise<void>
  ): Promise<string> {
    const generation = this.generation
    const sessionGeneration = this.sessionGenerations.get(sessionId) ?? 0
    const connectionProjectionGeneration = this.connectionGenerations.get(connectionGeneration) ?? 0
    const scopeKey = this.scopeKey(connectionGeneration, sessionId)
    const sessionBytes = this.bytesByScope.get(scopeKey) ?? 0
    if (sourceInfo.size > this.maxSessionBytes - sessionBytes) {
      throw new Error('Read-only linked-folder snapshots exceed the Session storage limit.')
    }
    let copiedBytes = 0
    let directory: string | undefined
    let sourceHandle: FileHandle | undefined
    const assertUnchanged = (current: Stats): void => {
      if (
        !current.isFile() ||
        current.dev !== sourceInfo.dev ||
        current.ino !== sourceInfo.ino ||
        current.size !== sourceInfo.size ||
        current.mtimeMs !== sourceInfo.mtimeMs ||
        current.ctimeMs !== sourceInfo.ctimeMs
      ) {
        throw new Error('Linked-folder file changed while preparing its snapshot.')
      }
    }
    try {
      sourceHandle = await open(sourcePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      assertUnchanged(await sourceHandle.stat())
      await validateSource()
      assertUnchanged(await stat(sourcePath))
      directory = await createOwnedTemporaryDirectory(
        tmpdir(),
        OS_TEMPORARY_PREFIXES.linkedReadOnly
      )
      if (
        !this.isCurrent(
          connectionGeneration,
          sessionId,
          generation,
          connectionProjectionGeneration,
          sessionGeneration
        )
      ) {
        throw new Error('Read-only linked-folder projection was superseded.')
      }
      this.scopes.set(scopeKey, { connectionGeneration, sessionId })
      let directories = this.directoriesByScope.get(scopeKey)
      if (!directories) {
        directories = new Set()
        this.directoriesByScope.set(scopeKey, directories)
      }
      directories.add(directory)

      const snapshotPath = join(directory, basename(sourcePath))
      const snapshotHash = createHash('sha256')
      // Share FileHandle ownership so stream cancellation cannot close a raw fd twice.
      await pipeline(
        createReadStream(sourcePath, { fd: sourceHandle, autoClose: false }),
        new Transform({
          transform: (chunk: Buffer, _encoding, callback) => {
            if (
              !this.isCurrent(
                connectionGeneration,
                sessionId,
                generation,
                connectionProjectionGeneration,
                sessionGeneration
              )
            ) {
              callback(new Error('Read-only linked-folder projection was superseded.'))
              return
            }
            const sessionBytes = this.bytesByScope.get(scopeKey) ?? 0
            if (sessionBytes + chunk.length > this.maxSessionBytes) {
              callback(
                new Error('Read-only linked-folder snapshots exceed the Session storage limit.')
              )
              return
            }
            snapshotHash.update(chunk)
            copiedBytes += chunk.length
            this.bytesByScope.set(scopeKey, sessionBytes + chunk.length)
            callback(null, chunk)
          }
        }),
        createWriteStream(snapshotPath, { flags: 'wx' })
      )
      // Windows can retain timestamps for same-size writes while a file handle is open.
      const sourceHash = createHash('sha256')
      for await (const chunk of createReadStream(sourcePath, {
        fd: sourceHandle,
        autoClose: false,
        start: 0,
        end: Math.max(0, sourceInfo.size - 1)
      })) {
        if (
          !this.isCurrent(
            connectionGeneration,
            sessionId,
            generation,
            connectionProjectionGeneration,
            sessionGeneration
          )
        ) {
          throw new Error('Read-only linked-folder projection was superseded.')
        }
        sourceHash.update(chunk)
      }
      if (snapshotHash.digest('hex') !== sourceHash.digest('hex')) {
        throw new Error('Linked-folder file changed while preparing its snapshot.')
      }
      assertUnchanged(await sourceHandle.stat())
      await validateSource()
      if (
        !this.isCurrent(
          connectionGeneration,
          sessionId,
          generation,
          connectionProjectionGeneration,
          sessionGeneration
        )
      ) {
        throw new Error('Read-only linked-folder projection was superseded.')
      }
      return snapshotPath
    } catch (error) {
      const current = this.isCurrent(
        connectionGeneration,
        sessionId,
        generation,
        connectionProjectionGeneration,
        sessionGeneration
      )
      if (current) {
        this.releaseReservation(scopeKey, copiedBytes)
      }
      if (directory) {
        const directories = this.directoriesByScope.get(scopeKey)
        directories?.delete(directory)
        if (directories?.size === 0) this.directoriesByScope.delete(scopeKey)
        if (current) this.removeDirectory(directory, connectionGeneration)
        else this.removeDirectorySynchronously(directory)
      }
      this.deleteScopeIfEmpty(scopeKey)
      throw error
    } finally {
      await sourceHandle?.close()
    }
  }

  resetSession(sessionId: string): void {
    this.sessionGenerations.set(sessionId, (this.sessionGenerations.get(sessionId) ?? 0) + 1)
    for (const [scopeKey, scope] of this.scopes) {
      if (scope.sessionId === sessionId) this.removeScope(scopeKey, false)
    }
  }

  clearGeneration(connectionGeneration: number): void {
    this.connectionGenerations.set(
      connectionGeneration,
      (this.connectionGenerations.get(connectionGeneration) ?? 0) + 1
    )
    for (const [scopeKey, scope] of this.scopes) {
      if (scope.connectionGeneration === connectionGeneration) this.removeScope(scopeKey, true)
    }
    for (const [directory, pendingGeneration] of this.pendingRemovalDirectories) {
      if (pendingGeneration !== connectionGeneration) continue
      this.pendingRemovalDirectories.delete(directory)
      this.removeDirectorySynchronously(directory)
    }
  }

  clear(): void {
    this.generation += 1
    this.sessionGenerations.clear()
    this.connectionGenerations.clear()
    const directories = new Set([
      ...[...this.directoriesByScope.values()].flatMap((value) => [...value]),
      ...this.pendingRemovalDirectories.keys()
    ])
    this.directoriesByScope.clear()
    this.bytesByScope.clear()
    this.scopes.clear()
    this.pendingRemovalDirectories.clear()
    for (const directory of directories) this.removeDirectorySynchronously(directory)
  }

  private isCurrent(
    connectionGeneration: number,
    sessionId: string,
    generation: number,
    connectionProjectionGeneration: number,
    sessionGeneration: number
  ): boolean {
    return (
      this.generation === generation &&
      (this.connectionGenerations.get(connectionGeneration) ?? 0) ===
        connectionProjectionGeneration &&
      (this.sessionGenerations.get(sessionId) ?? 0) === sessionGeneration
    )
  }

  private removeDirectory(directory: string, connectionGeneration: number): void {
    this.pendingRemovalDirectories.set(directory, connectionGeneration)
    void rm(directory, { recursive: true, force: true })
      .catch((error) => {
        log.warn('read-only linked-folder projection cleanup failed', errorLogFields(error))
      })
      .finally(() => this.pendingRemovalDirectories.delete(directory))
  }

  private removeDirectorySynchronously(directory: string): void {
    try {
      rmSync(directory, { recursive: true, force: true })
    } catch (error) {
      log.warn('read-only linked-folder projection cleanup failed', errorLogFields(error))
    }
  }

  private removeScope(scopeKey: string, synchronously: boolean): void {
    const scope = this.scopes.get(scopeKey)
    if (!scope) return
    const directories = this.directoriesByScope.get(scopeKey)
    this.directoriesByScope.delete(scopeKey)
    this.bytesByScope.delete(scopeKey)
    this.scopes.delete(scopeKey)
    if (!directories) return
    for (const directory of directories) {
      if (synchronously) this.removeDirectorySynchronously(directory)
      else this.removeDirectory(directory, scope.connectionGeneration)
    }
  }

  private releaseReservation(scopeKey: string, size: number): void {
    const next = Math.max(0, (this.bytesByScope.get(scopeKey) ?? 0) - size)
    if (next === 0) this.bytesByScope.delete(scopeKey)
    else this.bytesByScope.set(scopeKey, next)
  }

  private deleteScopeIfEmpty(scopeKey: string): void {
    if (!this.bytesByScope.has(scopeKey) && !this.directoriesByScope.has(scopeKey)) {
      this.scopes.delete(scopeKey)
    }
  }

  private scopeKey(connectionGeneration: number, sessionId: string): string {
    return `${connectionGeneration}:${sessionId}`
  }
}

export class FileReferenceResolver {
  private readonly adapters = new Map<FileReference['source'], FileReferenceAdapter>()

  constructor(
    adapters: FileReferenceAdapter[],
    private readonly lifecycle?: FileReferenceResolverLifecycle
  ) {
    for (const adapter of adapters) this.adapters.set(adapter.source, adapter)
  }

  async resolve(
    context: FileReferenceContext,
    reference: FileReference
  ): Promise<ResolvedFileReference> {
    const adapter = this.adapters.get(reference.source)
    if (!adapter) throw new Error(`File reference source is not configured: ${reference.source}`)

    const resolved = await adapter.resolve(context, reference)
    try {
      const fileInfo = resolved.trustedLease ? undefined : await stat(resolved.absolutePath)
      if (fileInfo && !fileInfo.isFile()) throw new Error('Referenced path is not a file.')

      return {
        ...resolved,
        uri: pathToFileURL(resolved.absolutePath).href,
        size: resolved.trustedLease?.size ?? fileInfo!.size
      }
    } catch (error) {
      await resolved.trustedLease?.close().catch(() => undefined)
      throw error
    }
  }

  resetSession(sessionId: string): void {
    this.lifecycle?.resetSession(sessionId)
  }

  clearGeneration(connectionGeneration: number): void {
    this.lifecycle?.clearGeneration(connectionGeneration)
  }

  clear(): void {
    this.lifecycle?.clear()
  }
}

export const createManagedFileReferenceResolver = (dependencies: {
  uploads?: UploadRepository
  artifacts?: ArtifactRepository
  literature?: Readonly<{
    resolveVersion: (versionId: string) => Promise<
      | Readonly<{
          path: string
          filename: string
          contentType: string
        }>
      | undefined
    >
  }>
  readOnlyProjectionMaxSessionBytes?: number
  // Resolves a granted local root id and current access level (settings-backed). Absent ⇒
  // linked-folder references stay unavailable, matching the pre-grant behavior.
  grantedRoots?: {
    resolveRoot: (rootId: string) => Promise<Pick<GrantedLocalRoot, 'path' | 'access'> | undefined>
  }
  managedFileVersions?: Pick<ManagedFileVersionService, 'openLatest' | 'openVersion'>
}): FileReferenceResolver => {
  const adapters: FileReferenceAdapter[] = []
  const readOnlyProjection = dependencies.grantedRoots
    ? new ReadOnlyLinkedFileProjection(dependencies.readOnlyProjectionMaxSessionBytes)
    : undefined

  const resolveLogicalReference = async (
    projectId: string,
    reference: FileReference
  ): Promise<ManagedFileReadLease> => {
    if (reference.source !== 'artifact' && reference.source !== 'upload') {
      throw new Error('Managed file reference must be an Artifact or Upload.')
    }
    let sourceFileId = reference.sourceFileId
    if (reference.source === 'upload' && exactUploadVersion in reference) {
      const locator = parseUploadVersionReference(reference.path)
      if (
        !reference.versionId ||
        !sourceFileId ||
        !locator?.sessionId ||
        locator.versionId !== reference.versionId ||
        locator.fileId !== sourceFileId ||
        locator.projectId !== projectId
      ) {
        throw new Error('Explicit Upload Version does not match its Project and file identity.')
      }
      if (!dependencies.managedFileVersions) {
        throw new Error('Exact managed file resolution is not configured.')
      }
      const lease = await dependencies.managedFileVersions.openVersion(
        { source: 'upload', projectId, fileId: sourceFileId },
        locator.versionId
      )
      if (lease.logicalFile.sessionId !== locator.sessionId) {
        await lease.close()
        throw new Error('Explicit Upload Version belongs to a different Session.')
      }
      return lease
    }
    if (reference.source === 'artifact') {
      const versionIdentity = parseArtifactVersionLocator(reference.path)
      if (versionIdentity) {
        if (versionIdentity.projectId !== projectId) {
          throw new Error('Artifact Version belongs to a different project.')
        }
        if (sourceFileId !== undefined && sourceFileId !== versionIdentity.artifactId) {
          throw new Error('Artifact source file does not match its Version locator.')
        }
        sourceFileId = versionIdentity.artifactId
        if (!dependencies.managedFileVersions) {
          throw new Error('Latest managed file resolution is not configured.')
        }
      }
    }
    if (!sourceFileId) {
      throw new Error('Managed file reference requires a logical identity.')
    }
    if (!dependencies.managedFileVersions) {
      throw new Error('Latest managed file resolution is not configured.')
    }
    return dependencies.managedFileVersions.openLatest({
      source: reference.source,
      projectId,
      fileId: sourceFileId
    })
  }

  if (dependencies.uploads || dependencies.managedFileVersions) {
    adapters.push({
      source: 'upload',
      resolve: async ({ projectId }, reference) => {
        if (reference.source !== 'upload') throw new Error('Invalid upload reference.')
        const logical = await resolveLogicalReference(projectId, reference)
        return {
          absolutePath: logical.path,
          name: logical.logicalFile.displayName,
          mimeType: logical.version.contentType ?? reference.mimeType,
          allowSkillImportReference: true,
          sourceFileId: logical.logicalFile.id,
          sourceSessionId: logical.logicalFile.sessionId,
          versionId: logical.version.id,
          checksum: logical.version.checksum,
          trustedLease: logical
        }
      }
    })
  }

  if (dependencies.artifacts || dependencies.managedFileVersions) {
    adapters.push({
      source: 'artifact',
      resolve: async ({ projectId }, reference) => {
        if (reference.source !== 'artifact') throw new Error('Invalid artifact reference.')
        const logical = await resolveLogicalReference(projectId, reference)
        return {
          absolutePath: logical.path,
          name: logical.logicalFile.displayName,
          mimeType: logical.version.contentType ?? reference.mimeType,
          allowSkillImportReference: false,
          sourceFileId: logical.logicalFile.id,
          sourceSessionId: logical.logicalFile.sessionId,
          versionId: logical.version.id,
          checksum: logical.version.checksum,
          trustedLease: logical
        }
      }
    })
  }

  if (dependencies.literature) {
    adapters.push({
      source: 'literature',
      resolve: async (_context, reference) => {
        if (reference.source !== 'literature') {
          throw new Error('Invalid Literature reference.')
        }
        const versionId = parseLiteratureAttachmentVersionReference(reference.path)
        if (!versionId || versionId !== reference.versionId) {
          throw new Error('Invalid Literature Attachment Version reference.')
        }
        const version = await dependencies.literature!.resolveVersion(versionId)
        if (!version) throw new Error('Literature Attachment Version is unavailable.')
        return {
          absolutePath: version.path,
          name: version.filename,
          mimeType: version.contentType,
          allowSkillImportReference: false
        }
      }
    })
  }

  if (dependencies.grantedRoots) {
    adapters.push({
      source: 'linked-folder',
      resolve: async ({ sessionId, connectionGeneration = 0 }, reference) => {
        if (reference.source !== 'linked-folder') {
          throw new Error('Invalid linked-folder reference.')
        }
        const root = await dependencies.grantedRoots!.resolveRoot(reference.rootId)
        if (!root) throw new Error(`Unknown granted folder root: ${reference.rootId}`)
        // The join is only lexical — the confinement proof is the realpath comparison below:
        // canonicalizing both sides catches '..' segments AND symlinks that point outside the
        // granted root, so neither can be used to escape it.
        const [resolvedRoot, resolvedFile] = await Promise.all([
          realpath(root.path),
          realpath(join(root.path, reference.relativePath))
        ])
        const relativeFile = relative(resolvedRoot, resolvedFile)
        if (
          isAbsolute(relativeFile) ||
          relativeFile === '..' ||
          relativeFile.startsWith(`..${sep}`)
        ) {
          throw new Error('Linked-folder reference escapes the granted folder.')
        }
        const fileInfo = await stat(resolvedFile)
        if (!fileInfo.isFile()) throw new Error('Referenced path is not a file.')
        return {
          absolutePath:
            root.access === 'ro'
              ? await readOnlyProjection!.materialize(
                  connectionGeneration,
                  sessionId,
                  resolvedFile,
                  fileInfo,
                  async () => {
                    const current = await dependencies.grantedRoots!.resolveRoot(reference.rootId)
                    if (
                      !current ||
                      current.path !== root.path ||
                      current.access !== root.access ||
                      (await realpath(root.path)) !== resolvedRoot ||
                      (await realpath(resolvedFile)) !== resolvedFile
                    ) {
                      throw new Error(
                        'Linked-folder reference changed while preparing its snapshot.'
                      )
                    }
                  }
                )
              : resolvedFile,
          name: reference.name,
          mimeType: reference.mimeType,
          allowSkillImportReference: false
        }
      }
    })
  }

  return new FileReferenceResolver(adapters, readOnlyProjection)
}

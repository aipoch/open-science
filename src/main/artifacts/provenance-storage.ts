import { type FileHandle, lstat, open, readFile, readdir, rename, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import {
  isRecoverableDurableJsonTemporaryFile,
  retryFileReplacement,
  type FileDurability
} from '@aipoch/durable-files'
import { assertWithinResourceBudget } from '../resource-budget-policy'

const storageKey = (...segments: string[]): string => segments.join('/')

const resolveStorageKey = (root: string, key: string): string => {
  if (!key || isAbsolute(key) || key.includes('\\')) {
    throw new Error('Invalid provenance storage key.')
  }
  const segments = key.split('/')
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error('Invalid provenance storage key.')
  }

  const candidate = resolve(root, ...segments)
  const relativePath = relative(resolve(root), candidate)
  if (!relativePath || relativePath === '..' || relativePath.startsWith(`..${sep}`)) {
    throw new Error('Invalid provenance storage key.')
  }
  return candidate
}

const readOptionalFile = async (path: string): Promise<Buffer | undefined> =>
  readFile(path).catch((error: unknown) => {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: unknown }).code === 'ENOENT'
    ) {
      return undefined
    }
    throw error
  })

export { readOptionalFile, resolveStorageKey, storageKey }

// The configured root may itself use a platform alias (/var -> /private/var). Below that owned
// root, reject links at every level so a Notebook directory cannot include unrelated local data.
export const assertRegularStoragePath = async (root: string, key: string): Promise<void> => {
  resolveStorageKey(root, key)
  const segments = key.split('/')
  for (let length = 1; length <= segments.length; length++) {
    const info = await lstat(join(root, ...segments.slice(0, length)))
    if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile()))
      throw new Error('Session package source contains a link or special file.')
  }
}

// Different repositories (and Prisma clients) can serve a save and its finalization.
// Share only the in-flight barrier. A completed task retains neither bytes nor a client.
const mirrorWrites = new Map<string, Promise<void>>()
// This bounded hint lets finalization avoid probing files just synced by the same
// process. A miss (including a restart) always uses the pending SQLite record.
const syncedMirrors = new Set<string>()

const mirrorIdentity = (root: string, versionId: string): string => resolve(root) + '\0' + versionId

export const versionMirrorsSynced = (root: string, versionId: string): boolean =>
  syncedMirrors.has(mirrorIdentity(root, versionId))

export const waitForVersionMirrors = (root: string, versionId: string): Promise<void> | undefined =>
  mirrorWrites.get(mirrorIdentity(root, versionId))

const publishVersionMirrors = (
  root: string,
  versionId: string,
  publish: () => Promise<void>
): Promise<void> => {
  const identity = mirrorIdentity(root, versionId)
  const current = mirrorWrites.get(identity)
  if (current) return current
  const writing = Promise.resolve()
    .then(publish)
    .then(() => {
      rememberSynced(identity)
    })
    .finally(() => mirrorWrites.delete(identity))
  mirrorWrites.set(identity, writing)
  return writing
}

const rememberSynced = (identity: string): void => {
  if (syncedMirrors.size >= 256) syncedMirrors.delete(syncedMirrors.values().next().value!)
  syncedMirrors.add(identity)
}

type Mirror = { name: string; bytes: Buffer; corruptMessage: string }

type MirrorRecord = {
  id: string
  artifactId: string
  contentStorageKey: string
  evidenceStorageKey: string
  evidenceJson: string
  evidenceChecksum: string
  executionSnapshotJson: string | null
  executionSnapshotChecksum: string | null
  executionSnapshotStorageKey: string | null
}

// The bytes belong to this save only. Never expose them to Prisma or callers.
export type PreparedMirror = Readonly<{ json: string; bytes: Buffer; checksum: string }>

type PreparedMirrors = {
  evidence: PreparedMirror
  execution?: PreparedMirror
}

export class ArtifactVersionMirrors {
  constructor(
    private readonly options: {
      storageRoot: string
      durability: FileDurability
      maxBytes: number
      sha256: (bytes: Buffer) => string
      createId: () => string
      reportFailure: (versionId: string, error: unknown) => void
    }
  ) {}

  async stage(
    version: MirrorRecord,
    prepared: PreparedMirrors,
    stagingDirectory: string,
    allowDeferred: boolean,
    signal?: AbortSignal
  ): Promise<((directory: string, committed: Promise<unknown>) => void) | undefined> {
    const mirrors = this.prepareMirrors(version, prepared)
    const { storageRoot, reportFailure } = this.options
    const { id } = version
    // Fall back to staging when the filesystem is already behind.
    if (allowDeferred && version.executionSnapshotJson && mirrorWrites.size < 8) {
      return (directory, committed) => {
        // Register before another client can observe pending. The save owns transaction
        // failures, and only a successful commit may start the detached file writes.
        const writing = publishVersionMirrors(storageRoot, id, async () => {
          await committed
          // Prepare both files concurrently, but never publish execution without evidence.
          // Wait for both cleanups before releasing the version to recovery.
          const evidence = this.publishMirror(directory, mirrors[0])
          const execution = this.publishMirror(directory, mirrors[1], evidence)
          const results = await Promise.allSettled([evidence, execution])
          for (const result of results) {
            if (result.status === 'rejected') throw result.reason
          }
          await this.options.durability.syncDirectory(directory)
        })
        void writing.catch((error: unknown) =>
          committed.then(
            () => reportFailure(id, error),
            () => undefined
          )
        )
      }
    }
    // Prepare independent mirrors together so the save does not wait for one
    // durable file before starting the other. All results are observed before
    // returning, which keeps staging cleanup deterministic on failure.
    const writes = await Promise.allSettled(
      mirrors.map(async (mirror) => {
        const path = join(stagingDirectory, mirror.name)
        await this.writeMirror(path, mirror, await open(path, 'wx'))
      })
    )
    for (const result of writes) {
      if (result.status === 'rejected') throw result.reason
    }
    if (signal?.aborted) throw new DOMException('The operation was aborted', 'AbortError')
    if (version.executionSnapshotJson)
      return (_, committed) => {
        void committed.then(
          () => rememberSynced(mirrorIdentity(storageRoot, id)),
          () => undefined
        )
      }
    return undefined
  }

  async ensurePendingMirrors(
    version: MirrorRecord,
    projectId: string,
    appSessionId: string
  ): Promise<void> {
    const root = this.options.storageRoot
    const key = storageKey(
      'artifacts',
      projectId,
      appSessionId,
      '.provenance',
      version.artifactId,
      'versions',
      version.id
    )
    if (
      version.contentStorageKey !== key + '/content' ||
      version.evidenceStorageKey !== key + '/evidence.json' ||
      version.executionSnapshotStorageKey !== key + '/execution.json' ||
      !version.executionSnapshotJson
    )
      throw new Error(`Invalid Artifact mirror ownership: ${version.id}`)
    if (versionMirrorsSynced(root, version.id)) return
    await publishVersionMirrors(root, version.id, async () => {
      await assertRegularStoragePath(root, version.contentStorageKey)
      await this.recoverMirrors(resolveStorageKey(root, key), this.prepareMirrors(version))
    })
  }

  private prepareMirrors(version: MirrorRecord, prepared?: PreparedMirrors): Mirror[] {
    const prepare = (
      name: string,
      canonical: string,
      expected: string | null,
      candidate?: PreparedMirror
    ): Mirror => {
      const fresh = candidate?.json === canonical ? candidate : undefined
      const bytes = fresh?.bytes ?? Buffer.from(canonical, 'utf8')
      assertWithinResourceBudget('file', bytes.length, this.options.maxBytes)
      const corruptMessage = `Artifact Version ${name} mirror is corrupt: ${version.id}`
      // Compare with the checksum returned by SQLite. Recovery has no local
      // preparation and must always hash the bytes it read from the database.
      if ((fresh?.checksum ?? this.options.sha256(bytes)) !== expected)
        throw new Error(corruptMessage)
      return { name: name + '.json', bytes, corruptMessage }
    }
    const mirrors = [
      prepare('evidence', version.evidenceJson, version.evidenceChecksum, prepared?.evidence)
    ]
    if (version.executionSnapshotJson)
      mirrors.push(
        prepare(
          'execution',
          version.executionSnapshotJson,
          version.executionSnapshotChecksum,
          prepared?.execution
        )
      )
    return mirrors
  }

  private async writeMirror(
    path: string,
    mirror: Mirror,
    file: FileHandle,
    after?: Promise<void>
  ): Promise<void> {
    try {
      await file.writeFile(mirror.bytes)
      await this.options.durability.syncFile(path, file)
    } finally {
      await file.close()
    }
    if (after) await after
  }

  private async publishMirror(
    directory: string,
    mirror: Mirror,
    after?: Promise<void>
  ): Promise<void> {
    const path = join(directory, mirror.name)
    const temporary = `${path}.${process.pid}-${this.options.createId()}.tmp`
    const file = await open(temporary, 'wx')
    try {
      await this.writeMirror(temporary, mirror, file, after)
      await retryFileReplacement(() => rename(temporary, path))
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
  }

  private async recoverMirrors(directory: string, mirrors: Mirror[]): Promise<void> {
    const entries = await readdir(directory)
    for (const mirror of mirrors) {
      const path = join(directory, mirror.name)
      for (const entry of entries) {
        if (
          entry.startsWith(mirror.name + '.') &&
          entry.endsWith('.tmp') &&
          isRecoverableDurableJsonTemporaryFile(path, entry)
        )
          await rm(join(directory, entry), { force: true })
      }
      if (entries.includes(mirror.name)) {
        const info = await lstat(path)
        if (
          !info.isFile() ||
          info.size !== mirror.bytes.length ||
          !(await readFile(path)).equals(mirror.bytes)
        )
          throw new Error(mirror.corruptMessage)
        continue
      }
      await this.publishMirror(directory, mirror)
    }
    await this.options.durability.syncDirectory(directory)
  }
}

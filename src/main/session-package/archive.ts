import { MAX_UPLOAD_FILE_BYTES } from '../../shared/uploads'
import { createHash } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import {
  packageAttachmentIndexSchema,
  filterInactivePackageIntroduction,
  getPackageIntroduction,
  isArchivedPackageAttachmentName,
  hasExtendedPackageAttachmentCapacity,
  hasNestedPackageAttachmentFolders,
  hasPackageConnectorArchives,
  hasPackageResources,
  PACKAGE_ATTACHMENT_LIMIT,
  PACKAGE_ATTACHMENT_FILE_LIMIT,
  PACKAGE_INTRODUCTION_HTML_MAX_BYTES,
  PACKAGE_HTML_INTRODUCTION_FILENAME,
  PACKAGE_NOTE_FILENAME,
  type PackageAttachmentIndex
} from '../../shared/package-attachment'
import { validIntroductionAssets, validIntroductionPath } from '../../shared/introduction-assets'
import { attachmentMembers, type AttachmentMember } from './attachment-archive-index'
import { z } from 'zod'
import { createReadStream, createWriteStream, type ReadStream } from 'node:fs'
import { lstat, mkdir, open, readdir, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { finished, pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import { Header, Pax, Parser } from 'tar'
import {
  PACKAGE_MAX_BYTES,
  PACKAGE_MAX_FILE_BYTES,
  PACKAGE_RO_CRATE_METADATA,
  sessionPackageManifestSchema,
  type SessionPackageManifest,
  type PackageProgress
} from '../../shared/session-package'
import { readFileWithinLimit } from '@aipoch/durable-files'
import { assertRegularStoragePath as assertPackageSourcePath } from '../artifacts/provenance-storage'
import { digestFileWithinBudget, readFilePageAndDigest } from '../bounded-file-io'
import { pacedFileTransform } from '../file-io-pacing'
import { assertPackageCapacity, packageCapacityChecker, packageDiskReserveBytes } from './capacity'
import { createPackageContentVerifier, fileIdentity } from './materialize'

// Keep this diagnostic stable across the inspection worker's error-message boundary.
export const PACKAGE_REQUIRES_UPDATE = 'Session package requires a newer version of Open Science.'
export const PACKAGE_DOT_SLASH_MEMBER = 'Session package archive members must not start with "./".'
const safeArchiveMemberName = (name: string): string | undefined =>
  /^\.\/[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/.test(name) &&
  !name.split('/').some((segment) => segment === '..')
    ? name
    : undefined
const archiveMemberNameDiagnostic = (name: string): string =>
  safeArchiveMemberName(name) ?? '<unsafe archive member name; re-export the package>'
export const isInvalidPackageArchive = (error: unknown): boolean =>
  error instanceof Error &&
  (('tarCode' in error && error.tarCode === 'TAR_BAD_ARCHIVE') ||
    ('code' in error && error.code === 'Z_BUF_ERROR'))
const compatibilityHeaderSchema = z.object({
  format: z.literal('open-science-session'),
  schemaVersion: z.number().int().positive(),
  requiredFeatures: z.array(z.string().min(1)).optional()
})
const assertPackageCompatibility = (value: unknown): void => {
  const header = compatibilityHeaderSchema.safeParse(value)
  if (!header.success) return // Malformed/foreign packages retain normal validation errors.
  const supportedFeatures = sessionPackageManifestSchema.shape.requiredFeatures.unwrap().element
  if (
    header.data.schemaVersion > sessionPackageManifestSchema.shape.schemaVersion.value ||
    header.data.requiredFeatures?.some((feature) => !supportedFeatures.safeParse(feature).success)
  )
    throw new Error(PACKAGE_REQUIRES_UPDATE)
}

export const PACKAGE_MAX_JSON_BYTES = 256 * 1024 ** 2
const MAX_MANIFEST_BYTES = 8 * 1024 ** 2
const INTRODUCTION_ROOT = 'attachment/introduction/'
const HTML_ENTRY = INTRODUCTION_ROOT + PACKAGE_HTML_INTRODUCTION_FILENAME
// Allow older archives containing a second copy of the introduction.
const MAX_ENTRIES = 10005 + PACKAGE_ATTACHMENT_LIMIT + PACKAGE_ATTACHMENT_FILE_LIMIT + 2
function entrySizeLimit(name: string, asset: boolean): number {
  if (name === HTML_ENTRY) return PACKAGE_INTRODUCTION_HTML_MAX_BYTES
  if (asset) return MAX_UPLOAD_FILE_BYTES
  if (name === 'manifest.json') return MAX_MANIFEST_BYTES
  if (name === 'attachment/attachment.json') return PACKAGE_MAX_JSON_BYTES
  if (name.startsWith('attachment/')) return MAX_UPLOAD_FILE_BYTES
  return name.endsWith('.json') ? PACKAGE_MAX_JSON_BYTES : PACKAGE_MAX_FILE_BYTES
}

const ENTRY_PATH =
  /^(manifest\.json|session\.json|records\.json|ro-crate-metadata\.json|README\.md|objects\/[a-f0-9]{64})$/
const GZIP_HEADER_BYTES = 10
const GZIP_COMMENT = Buffer.from(
  'AIPOCH Open-Science session package. Guide: https://github.com/aipoch/open-science/blob/main/README.md#open-a-science-package-with-an-agent\0',
  'latin1'
)

async function* withPackageGzipComment(chunks: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  // Node's gzip stream emits a fixed header without optional fields. FCOMMENT is a
  // null-terminated field after that header and leaves the compressed bytes and trailer intact.
  const header = Buffer.alloc(GZIP_HEADER_BYTES + GZIP_COMMENT.length)
  GZIP_COMMENT.copy(header, GZIP_HEADER_BYTES)
  let headerBytes = 0
  for await (const chunk of chunks) {
    if (headerBytes < GZIP_HEADER_BYTES) {
      const copied = chunk.copy(header, headerBytes, 0, GZIP_HEADER_BYTES - headerBytes)
      headerBytes += copied
      if (headerBytes < GZIP_HEADER_BYTES) continue
      header[3] |= 0x10
      yield header
      if (copied < chunk.length) yield chunk.subarray(copied)
    } else {
      yield chunk
    }
  }
}

export { assertPackageSourcePath }

export const fileChecksum = async (path: string, signal?: AbortSignal): Promise<string> =>
  (await digestFileWithinBudget(path, PACKAGE_MAX_BYTES, signal)).checksum

export const readPackageJson = async (path: string): Promise<unknown> =>
  JSON.parse(await readFileWithinLimit(path, PACKAGE_MAX_JSON_BYTES)) as unknown

const readRawArchivePackageAttachments = async (
  directory: string,
  signal?: AbortSignal
): Promise<{ index: PackageAttachmentIndex; members: AttachmentMember[] }> => {
  await assertPackageSourcePath(directory, 'attachment/attachment.json')
  const index = packageAttachmentIndexSchema.parse(
    await readPackageJson(join(directory, 'attachment', 'attachment.json'))
  )
  if (!index.files.length && !index.resourceReferences?.length)
    throw new Error('Empty session package attachment index.')
  // Traverse only declared directories, checking each parent before opening its children.
  // macOS readdir may return decomposed names for NFC archive entries.
  const children = new Map<string, Set<string>>([['', new Set(['attachment.json'])]])
  const members = await attachmentMembers(join(directory, 'attachment'), index, signal)
  for (const { archive: path } of members) {
    let parent = ''
    for (const segment of path.split('/')) {
      if (!children.has(parent)) children.set(parent, new Set())
      children.get(parent)!.add(segment)
      parent += segment + '/'
    }
  }
  for (const [parent, names] of children) {
    const entries = await readdir(join(directory, 'attachment', parent), { withFileTypes: true })
    for (const entry of entries) {
      const name = entry.name.normalize('NFC')
      const isDirectory = children.has(parent + name + '/')
      if (!names.delete(name) || !(isDirectory ? entry.isDirectory() : entry.isFile()))
        throw new Error('Session package attachment index is incomplete.')
    }
    if (names.size) throw new Error('Session package attachment index is incomplete.')
  }
  return { index, members }
}

export const readArchivePackageAttachments = async (
  directory: string,
  signal?: AbortSignal
): Promise<PackageAttachmentIndex> =>
  filterInactivePackageIntroduction(
    (await readRawArchivePackageAttachments(directory, signal)).index
  )

export type VerifiedArchive = {
  checksum: string
  files: Map<string, { identity: string; checksum: string }>
}

export type ArchiveInput = {
  path: string
  onChunk: (chunk: Buffer) => void
  finish: () => Promise<void>
}
const htmlFeature = 'attachment-introduction-html-v1'
const hasHtmlIntroduction = (index: PackageAttachmentIndex | null): boolean =>
  index?.introductionFormat === 'html' && Boolean(getPackageIntroduction(index))

export const packageAttachmentFeatures = (
  index: PackageAttachmentIndex | null,
  hasDirectory = false
): NonNullable<SessionPackageManifest['requiredFeatures']> => {
  if (!index) return []
  const features: NonNullable<SessionPackageManifest['requiredFeatures']> = ['attachment']
  if (hasHtmlIntroduction(index)) features.push(htmlFeature)
  if (hasDirectory) features.push('attachment-introduction-directory-v1')
  if (hasPackageResources(index)) features.push('attachment-resources-v1')
  if (hasPackageConnectorArchives(index)) features.push('attachment-connector-zip-v1')
  if (hasNestedPackageAttachmentFolders(index)) features.push('attachment-folders-v1')
  if (hasExtendedPackageAttachmentCapacity(index)) features.push('attachment-capacity-v1')
  return features
}

async function declaredAttachments(
  directory: string,
  manifest: SessionPackageManifest,
  signal?: AbortSignal
): Promise<{ index: PackageAttachmentIndex | null; members: AttachmentMember[] }> {
  const present = await lstat(join(directory, 'attachment')).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    }
  )
  const declared = manifest.requiredFeatures ?? []
  if (Boolean(present) !== declared.includes('attachment'))
    throw new Error('Session package attachment declaration is invalid.')
  const { index, members } = present
    ? await readRawArchivePackageAttachments(directory, signal)
    : { index: null, members: [] }
  if (
    index &&
    (index.sessionId !== manifest.source.sessionId || index.projectId !== manifest.source.projectId)
  )
    throw new Error('Session package attachment ownership mismatch.')
  const expected = packageAttachmentFeatures(
    index,
    members.some(({ archive }) => archive.startsWith('introduction/'))
  )
  if (declared.includes(htmlFeature) !== expected.includes(htmlFeature))
    throw new Error('Session package HTML introduction declaration is invalid.')
  const actual = declared.filter((feature) => feature.startsWith('attachment'))
  if (actual.length !== expected.length || expected.some((feature) => !actual.includes(feature)))
    throw new Error('Session package attachment feature declaration is invalid.')
  return { index, members }
}

export const writePackageArchive = async (
  directory: string,
  path: string,
  signal?: AbortSignal,
  onProgress?: (progress: PackageProgress) => void,
  inputs?: ReadonlyMap<string, ArchiveInput>,
  onDigest?: (digest: { sizeBytes: number; checksum: string }) => void
): Promise<void> => {
  const manifest = sessionPackageManifestSchema.parse(
    await readPackageJson(join(directory, 'manifest.json'))
  )
  // The manifest keeps one logical entry per storage key. The archive stores each shared object once.
  type ArchiveEntry = Pick<
    SessionPackageManifest['inventory'][number],
    'path' | 'sizeBytes' | 'checksum'
  > & {
    storageKey?: string
    sourcePath?: string
  }
  const entriesByPath = new Map<string, ArchiveEntry>()
  const addEntry = (entry: ArchiveEntry): void => {
    const existing = entriesByPath.get(entry.path)
    if (!existing) {
      entriesByPath.set(entry.path, entry)
      return
    }
    if (
      !manifest.requiredFeatures?.includes('content-dedupe') ||
      !entry.storageKey ||
      !existing.storageKey ||
      existing.storageKey === entry.storageKey ||
      existing.sizeBytes !== entry.sizeBytes ||
      existing.checksum !== entry.checksum
    )
      throw new Error('Session package inventory contains duplicate entries.')
  }
  addEntry({
    path: 'manifest.json',
    sizeBytes: (await stat(join(directory, 'manifest.json'))).size,
    checksum: await fileChecksum(join(directory, 'manifest.json'), signal)
  })
  for (const entry of manifest.inventory) addEntry(entry)
  const { index, members } = await declaredAttachments(directory, manifest, signal)
  if (index) {
    if (filterInactivePackageIntroduction(index) !== index)
      throw new Error('Session package contains an unselected introduction file.')
    const path = 'attachment/attachment.json'
    addEntry({
      path,
      sizeBytes: (await stat(join(directory, path))).size,
      checksum: await fileChecksum(join(directory, path), signal)
    })
    const note = getPackageIntroduction(index)
    const directoryMode = manifest.requiredFeatures?.includes(
      'attachment-introduction-directory-v1'
    )
    for (const file of members) {
      // Normalize verified legacy layouts even when writing directly from an extracted tree.
      const path = 'attachment/' + file.archive
      if (directoryMode && file.archive === note?.name) {
        if (!file.id) continue
        addEntry({
          path: INTRODUCTION_ROOT + file.archive,
          sourcePath: path,
          sizeBytes: file.size,
          checksum: file.sha256
        })
      } else addEntry({ path, sizeBytes: file.size, checksum: file.sha256 })
    }
  }
  if (entriesByPath.size > MAX_ENTRIES) throw new Error('Session package exceeds the entry limit.')
  const entries = [...entriesByPath.values()]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((entry) => {
      const header = new Header({
        path: entry.path,
        type: 'File',
        size: entry.sizeBytes,
        mode: 0o644
      })
      const block = Buffer.alloc(512)
      const pax = header.encode(block)
        ? new Pax({ path: entry.path, size: entry.sizeBytes }).encode()!
        : Buffer.alloc(0)
      return { ...entry, header: Buffer.concat([pax, block]) }
    })
  const tarBytes = entries.reduce(
    (sum, entry) => sum + entry.header.length + Math.ceil(entry.sizeBytes / 512) * 512,
    1024
  )
  // zlib deflateBound for windowBits=15, memLevel=8 and an 18-byte gzip wrapper.
  // Use division, not JS's 32-bit shifts: packages can exceed 4 GiB.
  // https://github.com/madler/zlib/blob/v1.3.1/deflate.c#L827-L830
  const archiveBound =
    tarBytes +
    Math.floor(tarBytes / 4096) +
    Math.floor(tarBytes / 16384) +
    Math.floor(tarBytes / 33554432) +
    25 +
    GZIP_COMMENT.length
  await assertPackageCapacity(dirname(path), archiveBound)
  const totalBytes = entries.reduce((sum, entry) => sum + entry.sizeBytes, 0)
  if (totalBytes > PACKAGE_MAX_BYTES) throw new Error('Session package exceeds the archive limit.')
  let completedBytes = 0
  onProgress?.({ phase: 'compressing', completedBytes, totalBytes })
  const archiveHash = onDigest && createHash('sha256')
  const compressed = pacedFileTransform(
    signal,
    1,
    archiveHash ? (chunk) => archiveHash.update(chunk) : undefined
  )
  let source: ReadStream | undefined
  try {
    await pipeline(
      // tar.Pack does not close its child file readers when destroyed. Own the Node reader,
      // retaining tar's Header/PAX encoders for the fixed, manifest-owned regular files.
      async function* ({ signal: streamSignal } = { signal }): AsyncGenerator<Buffer> {
        for (const entry of entries) {
          streamSignal?.throwIfAborted()
          const direct = inputs?.get(entry.path)
          const hash =
            direct || entry.path.startsWith('attachment/') ? createHash('sha256') : undefined
          const file = direct?.path ?? join(directory, entry.sourcePath ?? entry.path)
          const metadata = await lstat(file)
          streamSignal?.throwIfAborted()
          if (!metadata.isFile() || metadata.size !== entry.sizeBytes)
            throw new Error('Invalid or changed package source file.')
          yield entry.header
          source = createReadStream(file, { signal: streamSignal, highWaterMark: 64 * 1024 })
          const utf8 =
            entry.path === HTML_ENTRY ? new TextDecoder('utf-8', { fatal: true }) : undefined
          let bytes = 0
          for await (const chunk of source) {
            bytes += chunk.byteLength
            if (bytes > metadata.size)
              throw new Error('Package source file changed during compression.')
            utf8?.decode(chunk, { stream: true })
            hash?.update(chunk)
            direct?.onChunk(chunk)
            yield chunk
            completedBytes += chunk.byteLength
            onProgress?.({ phase: 'compressing', completedBytes, totalBytes })
          }
          utf8?.decode()
          if (bytes !== metadata.size)
            throw new Error('Package source file changed during compression.')
          if (hash && hash.digest('hex') !== entry.checksum)
            throw new Error('Session package content metadata mismatch.')
          await direct?.finish()
          const padding = (512 - (bytes % 512)) % 512
          if (padding) yield Buffer.alloc(padding)
        }
        yield Buffer.alloc(1024)
      },
      pacedFileTransform(signal),
      // Asynchronous zlib work keeps compression off the main event loop.
      createGzip({ level: 1, windowBits: 15, memLevel: 8 }),
      withPackageGzipComment,
      compressed,
      createWriteStream(path, { flags: 'wx' }),
      { signal }
    )
  } finally {
    // A pipeline failure can settle before an in-flight filesystem read closes. Await that
    // close before its caller removes staging files or releases the source Session.
    if (source) {
      source.destroy()
      await finished(source, { cleanup: true }).catch(() => undefined)
    }
  }
  const sizeBytes = (await stat(path)).size
  if (sizeBytes > PACKAGE_MAX_BYTES) throw new Error('Session package exceeds the archive limit.')
  if (archiveHash) onDigest!({ sizeBytes, checksum: archiveHash.digest('hex') })
}

// Validate attachment paths and quotas before writing, even when the index comes last.
// Only the final, verified manifest and index may publish any file authority.
type VerifiedAttachments = { index: PackageAttachmentIndex; members: AttachmentMember[] }
export const readPackageArchive = async (
  path: string,
  directory: string,
  signal?: AbortSignal,
  onProgress?: (progress: PackageProgress) => void,
  onVerified?: (result: VerifiedArchive) => void,
  onAttachments?: (attachments: VerifiedAttachments) => void
): Promise<SessionPackageManifest> => {
  const input = await open(path, 'r')
  const extractedFiles = new Set<string>()
  let completed = false
  try {
    const metadata = await input.stat()
    if (!metadata.isFile() || metadata.size > PACKAGE_MAX_BYTES)
      throw new Error('Session package exceeds the archive limit.')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const checkCapacity = await packageCapacityChecker(directory, packageDiskReserveBytes)
    const digests = new Map<string, string>()
    const introductionIdentities = new Map<string, string>()
    const entries = new Set<string>()
    let total = 0
    let unknownEntries = false
    let dotSlashMember: string | undefined
    let invalid: Error | undefined
    const controller = new AbortController()
    const abort = (): void => controller.abort(signal?.reason)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    let writes = Promise.resolve()
    // Never follow a pre-existing link below the private extraction root.
    const created = new Set<string>()
    const createParents = async (path: string): Promise<void> => {
      let parent = directory
      for (const part of path.split('/').slice(0, -1)) {
        parent = join(parent, part)
        if (!created.has(parent)) {
          await mkdir(parent, { mode: 0o700 })
          created.add(parent)
        }
      }
    }
    const extractor = new Parser({
      strict: true,
      maxMetaEntrySize: MAX_MANIFEST_BYTES,
      filter: (name, entry) => {
        const type = 'type' in entry ? entry.type : undefined
        const isDirectory = type === 'Directory'
        const introduction = name.startsWith(INTRODUCTION_ROOT)
        const path = name.slice(INTRODUCTION_ROOT.length)
        const asset =
          introduction && !isDirectory && name !== HTML_ENTRY && path !== PACKAGE_NOTE_FILENAME
        total += entry.size
        if (
          entries.has(name) ||
          (isDirectory && entry.size !== 0) ||
          entries.size >= MAX_ENTRIES ||
          (!isDirectory && type !== 'File') ||
          name.length > 2048 ||
          !Number.isSafeInteger(entry.size) ||
          entry.size < 0 ||
          entry.size > entrySizeLimit(name, asset) ||
          total > PACKAGE_MAX_BYTES
        ) {
          invalid = new Error('Session package contains an unsafe, duplicate or oversized entry.')
          controller.abort(invalid)
          return false
        }
        try {
          checkCapacity(total)
        } catch (error) {
          invalid = error as Error
          controller.abort(invalid)
          return false
        }
        entries.add(name)
        const introductionDirectory =
          introduction &&
          (!path || (path.endsWith('/') && validIntroductionPath(path.slice(0, -1))))
        const attachmentFile =
          (introduction &&
            (!asset || validIntroductionAssets([{ path, size: entry.size }], 'html'))) ||
          name === 'attachment/attachment.json' ||
          (name.startsWith('attachment/') &&
            isArchivedPackageAttachmentName(name.slice('attachment/'.length)))
        if (
          isDirectory
            ? name !== 'objects/' && name !== 'attachment/' && !introductionDirectory
            : !ENTRY_PATH.test(name) && !attachmentFile
        ) {
          // Never extract unknown entries. Read the manifest before choosing an incompatibility
          // diagnostic, including archives whose future metadata precedes manifest.json.
          unknownEntries = true
          if (name.startsWith('./')) dotSlashMember ??= archiveMemberNameDiagnostic(name)
          return false
        }
        return true
      },
      onReadEntry: (entry) => {
        // Keep filesystem ownership outside tar.Unpack, whose asynchronous child writes can
        // outlive parser cancellation. The chain also bounds writes for many empty entries.
        writes = writes
          .then(async () => {
            controller.signal.throwIfAborted()
            const file = join(directory, entry.path)
            await createParents(entry.path)
            if (entry.type === 'Directory') {
              entry.resume()
              return
            }
            controller.signal.throwIfAborted()
            const existing = await lstat(file).catch((error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return undefined
              throw error
            })
            if (!existing) extractedFiles.add(file)
            const hash = createHash('sha256')
            const paced = pacedFileTransform(controller.signal, 1, (chunk) => hash.update(chunk))
            await pipeline(
              entry as unknown as NodeJS.ReadableStream,
              paced,
              createWriteStream(file, { flags: 'wx', mode: 0o600 }),
              { signal: controller.signal }
            )
            if (
              entry.path.startsWith(INTRODUCTION_ROOT) ||
              entry.path === 'attachment/attachment.json'
            )
              introductionIdentities.set(
                entry.path,
                fileIdentity(await lstat(file, { bigint: true }))
              )
            digests.set(entry.path, hash.digest('hex'))
            if (entry.path === 'manifest.json')
              assertPackageCompatibility(
                JSON.parse(await readFileWithinLimit(file, MAX_MANIFEST_BYTES))
              )
          })
          .catch((error: Error) => {
            invalid ??= error
            controller.abort(error)
          })
      }
    })
    // tar skips unsupported member types (e.g. sparse files) without invoking filter.
    extractor.on('ignoredEntry', () => {
      unknownEntries = true
    })
    const compressedHash = onVerified && createHash('sha256')
    let readBytes = 0
    const source = input.createReadStream({ highWaterMark: 64 * 1024 })
    source.on('data', (chunk) => {
      compressedHash?.update(chunk)
      readBytes += Buffer.byteLength(chunk)
      onProgress?.({
        phase: 'validating',
        importStage: 'read-archive',
        completedBytes: readBytes,
        totalBytes: metadata.size
      })
    })
    try {
      await pipeline(
        source,
        pacedFileTransform(controller.signal),
        extractor as unknown as NodeJS.WritableStream,
        {
          signal: controller.signal
        }
      )
      await writes
      if (invalid) throw invalid
    } catch (error) {
      invalid ??= error as Error
      controller.abort(invalid)
      await writes
      throw invalid
    } finally {
      signal?.removeEventListener('abort', abort)
    }
    if (dotSlashMember) throw new Error(`${PACKAGE_DOT_SLASH_MEMBER} Member: ${dotSlashMember}`)
    if (unknownEntries)
      throw new Error('Session package contains an unsafe, duplicate or oversized entry.')
    const after = await stat(path)
    if (
      after.dev !== metadata.dev ||
      after.ino !== metadata.ino ||
      after.size !== metadata.size ||
      after.mtimeMs !== metadata.mtimeMs ||
      after.ctimeMs !== metadata.ctimeMs
    )
      throw new Error('Session package changed during import.')
    const files: VerifiedArchive['files'] = new Map()
    const manifest = await validatePackageDirectory(
      directory,
      signal,
      entries,
      onProgress,
      undefined,
      digests,
      onVerified ? files : undefined,
      undefined,
      onAttachments
    )
    // Validation may spend time on other objects after accepting the streamed digest.
    // Bind it to the exact extracted introduction before handing off the directory.
    for (const [member, identity] of introductionIdentities) {
      signal?.throwIfAborted()
      await assertPackageSourcePath(directory, member)
      if (fileIdentity(await lstat(join(directory, member), { bigint: true })) !== identity)
        throw new Error('Session package introduction changed during import.')
    }
    if (compressedHash) onVerified!({ checksum: compressedHash.digest('hex'), files })
    completed = true
    return manifest
  } finally {
    if (!completed)
      await Promise.all(
        [...extractedFiles].map((file) => rm(file, { force: true }).catch(() => undefined))
      )
    await input.close()
  }
}

export const validatePackageDirectory = async (
  directory: string,
  signal?: AbortSignal,
  entries?: Set<string>,
  onProgress?: (progress: PackageProgress) => void,
  omittedStorageKeys: ReadonlySet<string> = new Set(),
  extractedDigests?: ReadonlyMap<string, string>,
  files?: VerifiedArchive['files'],
  unavailableObjects?: Set<string>,
  onAttachments?: (attachments: VerifiedAttachments) => void
): Promise<SessionPackageManifest> => {
  const rawManifest: unknown = JSON.parse(
    await readFileWithinLimit(join(directory, 'manifest.json'), MAX_MANIFEST_BYTES)
  )
  assertPackageCompatibility(rawManifest)
  const manifest = sessionPackageManifestSchema.parse(rawManifest)
  const declared = new Set(['manifest.json', 'objects/'])
  const { index, members } = await declaredAttachments(directory, manifest, signal)
  if (index) {
    declared.add('attachment/')
    declared.add('attachment/attachment.json')
    for (const file of members) {
      const path = 'attachment/' + file.archive
      for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1))
        declared.add(path.slice(0, i + 1))
      declared.add(path)
      await assertPackageSourcePath(directory, path)
      const source = join(directory, path)
      const info = await lstat(source)
      if ((entries && !entries.has(path)) || !info.isFile() || info.size !== file.size)
        throw new Error('Session package attachment checksum or size mismatch.')
      let checksum = extractedDigests?.get(path)
      if (path === HTML_ENTRY) {
        const html = await readFilePageAndDigest(
          source,
          0,
          PACKAGE_INTRODUCTION_HTML_MAX_BYTES,
          signal
        )
        if (html.truncated || !isUtf8(html.page))
          throw new Error('Invalid HTML introduction encoding.')
        checksum = html.checksum
      }
      if ((checksum ?? (await fileChecksum(source, signal))) !== file.sha256)
        throw new Error('Session package attachment checksum or size mismatch.')
    }
  }
  // Duplicate inventory paths are valid only as content-dedupe aliases with identical bytes.
  const contentPaths = new Map<
    string,
    Pick<SessionPackageManifest['inventory'][number], 'sizeBytes' | 'checksum' | 'storageKey'>
  >()
  const metadata = manifest.inventory.filter((entry) => entry.path === PACKAGE_RO_CRATE_METADATA)
  if (
    Boolean(manifest.requiredFeatures?.includes('ro-crate')) !== (metadata.length === 1) ||
    metadata.some((entry) => entry.kind !== 'metadata' || entry.storageKey !== undefined) ||
    manifest.inventory.some(
      (entry) => entry.kind === 'metadata' && entry.path !== PACKAGE_RO_CRATE_METADATA
    )
  )
    throw new Error('RO-Crate package capability declaration is invalid.')
  if (
    manifest.inventory.reduce((sum, entry) => sum + (entry.storageKey ? entry.sizeBytes : 0), 0) >
    PACKAGE_MAX_BYTES
  )
    throw new Error('Session package exceeds the reconstructed content limit.')
  const verifyContent = createPackageContentVerifier()
  let completedFiles = 0
  onProgress?.({
    phase: 'validating',
    importStage: 'verify-archive',
    completedFiles,
    totalFiles: manifest.inventory.length
  })
  for (const entry of manifest.inventory) {
    signal?.throwIfAborted()
    const existing = contentPaths.get(entry.path)
    if (declared.has(entry.path)) {
      if (
        !existing ||
        !manifest.requiredFeatures?.includes('content-dedupe') ||
        !entry.storageKey ||
        !existing.storageKey ||
        existing.storageKey === entry.storageKey ||
        existing.sizeBytes !== entry.sizeBytes ||
        existing.checksum !== entry.checksum
      )
        throw new Error('Session package inventory contains duplicate entries.')
    } else {
      contentPaths.set(entry.path, entry)
    }
    declared.add(entry.path)
    // Forwarding replaces optional film objects from verified local copies. Import callers
    // never omit content, and a shared object still needs verification for its other aliases.
    if (entry.storageKey && omittedStorageKeys.has(entry.storageKey)) continue
    const file = join(directory, entry.path)
    // Only forwarding a previously verified import may defer a missing or damaged object.
    // Metadata, links, special files, and incoming archives always use strict validation.
    const recoverable = unavailableObjects && entry.storageKey && entry.path.startsWith('objects/')
    let details
    try {
      await assertPackageSourcePath(directory, entry.path)
      details = await lstat(file, { bigint: true })
    } catch (error) {
      if (!recoverable || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      unavailableObjects.add(entry.path)
      continue
    }
    if (
      !details.isFile() ||
      details.size !== BigInt(entry.sizeBytes) ||
      (extractedDigests?.get(entry.path) ??
        (await verifyContent(file, entry.sizeBytes, signal)).checksum) !== entry.checksum
    ) {
      if (recoverable && details.isFile() && details.size <= BigInt(PACKAGE_MAX_FILE_BYTES)) {
        unavailableObjects.add(entry.path)
        continue
      }
      // The inspection worker already preserves this archive classification across processes.
      throw Object.assign(new Error('Session package content checksum or size mismatch.'), {
        tarCode: 'TAR_BAD_ARCHIVE'
      })
    }
    if (entry.storageKey?.startsWith('uploads/'))
      files?.set(entry.path, { identity: fileIdentity(details), checksum: entry.checksum })
    onProgress?.({
      phase: 'validating',
      importStage: 'verify-archive',
      completedFiles: ++completedFiles,
      totalFiles: manifest.inventory.length
    })
  }
  if (
    !declared.has('session.json') ||
    !declared.has('records.json') ||
    !declared.has('README.md') ||
    (entries && [...entries].some((name) => !declared.has(name)))
  ) {
    throw new Error('Session package inventory is incomplete.')
  }
  if (index && onAttachments) {
    const visible = filterInactivePackageIntroduction(index)
    const ids = new Set(visible.files.map((file) => file.id))
    onAttachments({
      index: visible,
      members: members.filter((file) => !file.id || ids.has(file.id))
    })
  }
  return manifest
}

export const packageEntry = async (
  directory: string,
  path: string,
  kind: SessionPackageManifest['inventory'][number]['kind'],
  signal?: AbortSignal
): Promise<SessionPackageManifest['inventory'][number]> => ({
  path,
  kind,
  sizeBytes: (await stat(join(directory, path))).size,
  checksum: await fileChecksum(join(directory, path), signal)
})

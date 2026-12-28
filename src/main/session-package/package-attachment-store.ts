import {
  linkOrCopyPackageAttachment,
  type PreparedAttachmentSnapshot
} from './package-attachment-snapshot'
import {
  hasIntroductionDirectory,
  readIntroductionDirectory,
  indexedFilePath,
  introductionFilePath
} from './attachment-archive-index'
import { validIntroductionAsset, validIntroductionAssets } from '../../shared/introduction-assets'
import { constants, createReadStream } from 'node:fs'
import { isUtf8 } from 'node:buffer'
import { open, stat } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { mkdir, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import {
  defaultFileDurability,
  readFileWithinLimit,
  retryFileReplacement,
  writeDurableJsonFile
} from '@aipoch/durable-files'
import { createLogger, errorLogFields } from '@aipoch/diagnostics/node'
import {
  PACKAGE_ATTACHMENT_LIMIT,
  PACKAGE_HTML_INTRODUCTION_FILENAME,
  PACKAGE_MAX_ATTACHMENT_ENTRIES,
  PACKAGE_INTRODUCTION_HTML_MAX_BYTES,
  PACKAGE_NOTE_INLINE_BYTES,
  PACKAGE_NOTE_FILENAME,
  filterInactivePackageIntroduction,
  getPackageIntroduction,
  getPackageIntroductionFormat,
  isPackageIntroductionFilename,
  type PackageNotePage,
  packageAttachmentDraftFromIndex,
  packageAttachmentDraftNames,
  packageAttachmentCategoryPath,
  packageAttachmentIndexSchema,
  parsePendingAttachmentPreviewId,
  packageAttachmentKey,
  packageIntroductionFilename,
  packageResourceKey,
  safePackageAttachmentName,
  type PackageAttachmentDraft,
  type PackageAttachmentIndex,
  type PackageAttachmentPreview,
  type PackageResource
} from '../../shared/package-attachment'
import {
  sessionPackageRequestSchema,
  type SessionPackageRequest
} from '../../shared/session-package'
import type { ArtifactPreviewResult, ReadArtifactPreviewRequest } from '../../shared/artifacts'
import { assertRegularStoragePath } from '../artifacts/provenance-storage'
import { assertPathInsideRoot } from '../uploads/storage-helpers'
import {
  pendingPackageAttachment,
  registerPendingPreviewCleanup
} from '../uploads/package-attachment-pending'
import { fileChecksum, PACKAGE_MAX_JSON_BYTES } from './archive'
import { MAX_UPLOAD_FILE_BYTES } from '../../shared/uploads'
import {
  PackageAttachmentPreviewCache,
  type AttachmentPreviewFile
} from './package-attachment-preview'
import { fileIdentity } from './materialize'
import {
  readBoundedManagedFilePreview,
  readBoundedManagedFilePreviewLease
} from '../managed-file-preview'
import {
  caseAttachmentPreviewMimeType,
  readExactRange,
  type ManagedPreviewTrustedLease
} from '../managed-preview-resources'

const optional = async <T>(work: Promise<T>): Promise<T | undefined> =>
  work.catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })

function legacyOrdinaryHtml(
  index: PackageAttachmentIndex | null | undefined
): PackageAttachmentIndex['files'][number] | undefined {
  if (!index || index.introductionFormat !== undefined) return undefined
  return index.files.find(
    ({ name, resource }) =>
      !resource && packageAttachmentKey(name) === PACKAGE_HTML_INTRODUCTION_FILENAME
  )
}

export type PreparedPackageResource = PackageResource & {
  archive?: { fileName: string; bytes: Uint8Array; contentSha256?: string }
  wholeSpecialistPackage?: true
}
export type PreparedAttachmentExport = PreparedAttachmentSnapshot & {
  publish(): Promise<void>
  discard(): Promise<void>
}
const readIndex = async (dir: string, name: string): Promise<PackageAttachmentIndex> => {
  await assertRegularStoragePath(dir, name)
  return packageAttachmentIndexSchema.parse(
    JSON.parse(await readFileWithinLimit(join(dir, name), PACKAGE_MAX_JSON_BYTES))
  )
}
async function writeEditedNote(
  source: string,
  destination: string,
  size: number,
  pages: PackageNotePage[],
  signal?: AbortSignal
): Promise<number> {
  const replacements = [...pages].sort((a, b) => a.offset - b.offset)
  let previousEnd = 0
  let editedSize = size
  for (const { offset, end, text } of replacements) {
    if (offset < previousEnd || end > size)
      throw new Error('Invalid package description edit range.')
    editedSize += Buffer.byteLength(text) - (end - offset)
    previousEnd = end
  }
  if (editedSize > MAX_UPLOAD_FILE_BYTES) throw new Error('Package description is too large.')
  const output = await open(destination, 'wx', 0o600)
  async function* contents(): AsyncGenerator<Buffer> {
    let offset = 0
    for (const page of replacements) {
      if (offset < page.offset)
        yield* createReadStream(source, { start: offset, end: page.offset - 1 })
      yield Buffer.from(page.text)
      offset = page.end
    }
    if (offset < size) yield* createReadStream(source, { start: offset, end: size - 1 })
  }
  try {
    await pipeline(contents(), output.createWriteStream(), { signal })
    return (await stat(destination)).size
  } finally {
    await output.close()
  }
}
export type ApprovedAttachmentVersion = {
  originalName: string
  size: number
  checksum: string
  mimeType: string
  categoryId: string | null
  copyTo(destination: string): Promise<void>
}

export class PackageAttachmentStore {
  private readonly previewCache = new PackageAttachmentPreviewCache()
  private previewClosing = false
  private readonly exports = new Set<string>()
  private readonly preparedExports = new Set<string>()
  async lockExport(identity: SessionPackageRequest): Promise<void> {
    const dir = this.directory(identity)
    await this.serial(dir, async () => {
      await this.recover(identity, dir)
      this.exports.add(dir)
    })
  }
  releaseExport(identity: SessionPackageRequest): void {
    this.exports.delete(this.directory(identity))
  }
  private readonly recovered = new Set<string>()
  private readonly writes = new Map<string, Promise<unknown>>()
  constructor(private readonly root: string) {}
  private directory(identity: SessionPackageRequest): string {
    const { projectId, sessionId } = sessionPackageRequestSchema.parse(identity)
    const dir = join(this.root, 'uploads', 'attachment', projectId, sessionId)
    assertPathInsideRoot(this.root, dir)
    return dir
  }
  private async serial<T>(dir: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.writes.get(dir)
    const next = Promise.resolve(previous)
      .catch(() => undefined)
      .then(fn)
    this.writes.set(dir, next)
    try {
      return await next
    } finally {
      if (this.writes.get(dir) === next) this.writes.delete(dir)
    }
  }
  private async recover(identity: SessionPackageRequest, dir: string): Promise<void> {
    if (this.preparedExports.has(dir)) return
    const key = `uploads/attachment/${identity.projectId}/${identity.sessionId}`
    if (!(await optional(assertRegularStoragePath(this.root, key).then(() => true)))) return
    if (this.recovered.has(dir)) return
    const journal = await optional(readIndex(dir, '.commit.json'))
    const incoming = join(dir, '.incoming')
    if (journal) {
      if (journal.projectId !== identity.projectId || journal.sessionId !== identity.sessionId)
        throw new Error('Invalid package attachment journal owner.')
      const previous =
        journal.introductionFormat === 'html'
          ? await optional(readIndex(dir, 'attachment.json'))
          : undefined
      if (
        previous &&
        (previous.projectId !== identity.projectId || previous.sessionId !== identity.sessionId)
      )
        throw new Error('Invalid package attachment owner.')
      const entry = getPackageIntroduction(journal)
      const folder = await optional(
        assertRegularStoragePath(dir, '.incoming/introduction').then(() => true)
      )
      // The journal is the commit point. A retry can resume after moving the old generation.
      if (folder && entry) {
        // Old journals may also contain an ID-staged copy. Discard it before the swap.
        await rm(join(incoming, entry.id), { force: true })
        await rm(join(dir, entry.name), { force: true })
        if (await optional(assertRegularStoragePath(dir, 'introduction').then(() => true)))
          await rename(join(dir, 'introduction'), join(incoming, 'previous'))
        await rename(join(incoming, 'introduction'), join(dir, 'introduction'))
      }
      for (const file of journal.files) {
        if (
          !(await optional(assertRegularStoragePath(dir, `.incoming/${file.id}`).then(() => true)))
        )
          continue
        if (file === entry && (await hasIntroductionDirectory(dir)))
          await rename(join(dir, 'introduction'), join(incoming, 'previous'))
        await rename(join(incoming, file.id), join(dir, file.name))
      }
      // Only normalize the old spelling after the atomic replacement has succeeded.
      const oldName = legacyOrdinaryHtml(previous)?.name
      const name = PACKAGE_HTML_INTRODUCTION_FILENAME
      if (
        oldName &&
        oldName !== name &&
        entry?.name === name &&
        !(await hasIntroductionDirectory(dir))
      ) {
        const entries = await readdir(dir)
        if (entries.includes(oldName)) {
          await assertRegularStoragePath(dir, name)
          if (entries.includes(name)) await rm(join(dir, oldName))
          else await rename(join(dir, oldName), join(dir, name))
        }
      }
      await defaultFileDurability.syncDirectory(dir)
      await rename(join(dir, '.commit.json'), join(dir, 'attachment.json'))
    }
    await rm(incoming, { recursive: true, force: true })
    const index = await optional(readIndex(dir, 'attachment.json'))
    if (index && (index.projectId !== identity.projectId || index.sessionId !== identity.sessionId))
      throw new Error('Invalid package attachment owner.')
    await this.pruneUnindexed(identity, dir, index)
  }

  private async pruneUnindexed(
    identity: SessionPackageRequest,
    dir: string,
    index: PackageAttachmentIndex | undefined
  ): Promise<void> {
    const keep = new Set([
      'attachment.json',
      '.session-package-owner',
      '.legacy-introduction', // Leave directories created by earlier development builds alone.
      ...this.previewCache.keep(dir, index?.files ?? []),
      ...(index?.files.map((f) => packageAttachmentKey(f.name)) ?? [])
    ])
    try {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (entry.name === 'introduction' && entry.isDirectory() && getPackageIntroduction(index))
          continue
        if (!keep.has(packageAttachmentKey(entry.name)))
          await rm(join(dir, entry.name), { recursive: true, force: true })
      }
      this.previewCache.forgetPruned(dir, keep)
      await defaultFileDurability.syncDirectory(dir)
      this.recovered.add(dir)
    } catch (error) {
      // The index is authoritative. Recovery retries unindexed byte cleanup on the next access.
      createLogger('session-package').warn('Package attachment cleanup deferred', {
        projectId: identity.projectId,
        sessionId: identity.sessionId,
        ...errorLogFields(error)
      })
    }
  }
  async read(identity: SessionPackageRequest): Promise<PackageAttachmentIndex | null> {
    const dir = this.directory(identity)
    return this.serial(dir, () => this.readCurrentIndex(identity, dir))
  }
  async readForkIndex(identity: SessionPackageRequest): Promise<PackageAttachmentIndex | null> {
    // An ordinary Session may have a private export draft. Only forks publish a fork receipt.
    const { projectId, sessionId } = sessionPackageRequestSchema.parse(identity)
    const receipt = ['artifacts', projectId, sessionId, '.session-fork', 'receipt.json'].join('/')
    const published = await optional(assertRegularStoragePath(this.root, receipt).then(() => true))
    return published ? this.read(identity) : null
  }
  async removeSession(identity: SessionPackageRequest): Promise<void> {
    const dir = this.directory(identity)
    const key = `uploads/attachment/${identity.projectId}/${identity.sessionId}`
    await this.serial(dir, async () => {
      if (this.preparedExports.has(dir))
        throw new Error('This session is being exported. Try again when it finishes.')
      if (await optional(assertRegularStoragePath(this.root, key).then(() => true))) {
        await rm(dir, { recursive: true, force: true })
      }
      this.previewCache.forgetPruned(dir, new Set())
      this.recovered.delete(dir)
      this.exports.delete(dir)
    })
  }
  async removeProject(projectId: string): Promise<void> {
    const id = sessionPackageRequestSchema.shape.projectId.parse(projectId)
    const key = `uploads/attachment/${id}`
    if (!(await optional(assertRegularStoragePath(this.root, key).then(() => true)))) return
    const directory = join(this.root, key)
    for (const child of await readdir(directory, { withFileTypes: true })) {
      if (
        child.isDirectory() &&
        sessionPackageRequestSchema.shape.sessionId.safeParse(child.name).success
      )
        await this.removeSession({ projectId: id, sessionId: child.name })
    }
    await rmdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error
    })
  }
  private async readCurrentIndex(
    identity: SessionPackageRequest,
    dir: string,
    raw = false
  ): Promise<PackageAttachmentIndex | null> {
    await this.recover(identity, dir)
    const index = await optional(readIndex(dir, 'attachment.json'))
    if (index && (index.projectId !== identity.projectId || index.sessionId !== identity.sessionId))
      throw new Error('Package attachment ownership mismatch.')
    return index && !raw ? filterInactivePackageIntroduction(index) : (index ?? null)
  }
  async locate(
    identity: SessionPackageRequest,
    id: string,
    expectedSha256?: string
  ): Promise<{ file: PackageAttachmentIndex['files'][number]; path: string }> {
    return this.withFile(identity, id, expectedSha256, async (file, path) => ({ file, path }))
  }
  async withFile<T>(
    identity: SessionPackageRequest,
    id: string,
    expectedSha256: string | undefined,
    read: (file: PackageAttachmentIndex['files'][number], path: string) => Promise<T>
  ): Promise<T> {
    const dir = this.directory(identity)
    return this.serial(dir, async () => {
      const index = await this.readCurrentIndex(identity, dir)
      const file = index?.files.find((f) => f.id === id)
      if (!file) throw new Error('Unknown package attachment.')
      if (expectedSha256 && expectedSha256 !== file.sha256)
        throw new Error(
          'Package attachment changed. Reopen the attachment to preview the latest version.'
        )
      const path = await indexedFilePath(dir, file.name, getPackageIntroduction(index))
      return read(file, path)
    })
  }

  private withPreviewFile<T>(
    identity: SessionPackageRequest,
    id: string,
    expectedSha256: string | undefined,
    read: (
      file: AttachmentPreviewFile,
      path: string,
      pending?: { operationId: string; pendingId: string; signal: AbortSignal }
    ) => Promise<T>
  ): Promise<T> {
    const pending = parsePendingAttachmentPreviewId(id)
    if (!pending) return this.withFile(identity, id, expectedSha256, read)
    return this.serial(this.directory(identity), async () => {
      const upload = await pendingPackageAttachment(
        pending.operationId,
        pending.pendingId,
        identity
      )
      if (!expectedSha256 || upload.checksum !== expectedSha256)
        throw new Error('Pending package attachment changed.')
      return read(
        {
          id,
          name: upload.originalName,
          originalName: upload.originalName,
          size: upload.size,
          mimeType: upload.mimeType || 'application/octet-stream',
          sha256: expectedSha256
        },
        upload.path,
        { ...pending, signal: upload.signal }
      )
    })
  }

  readPreview(
    identity: SessionPackageRequest,
    id: string,
    expectedSha256: string | undefined,
    options: Pick<ReadArtifactPreviewRequest, 'encoding' | 'offset' | 'maxBytes'> & {
      relativePath?: string
      expectedRevision?: number
    }
  ): Promise<ArtifactPreviewResult> {
    const { relativePath } = options
    if (relativePath !== undefined) {
      const dir = this.directory(identity)
      return this.serial(dir, async () => {
        const index = await this.readCurrentIndex(identity, dir)
        const file = index && getPackageIntroduction(index)
        if (!index || !file || file.id !== id) throw new Error('Invalid introduction path.')
        if (options.expectedRevision !== index.revision || expectedSha256 !== file.sha256)
          throw new Error(
            'Package attachment changed. Reopen the attachment to preview the latest version.'
          )
        if (!validIntroductionAsset(relativePath, getPackageIntroductionFormat(index)))
          throw new Error('Invalid introduction path.')
        const path = await introductionFilePath(dir, relativePath)
        return readBoundedManagedFilePreview(
          path,
          {
            path,
            encoding: 'base64',
            offset: options.offset,
            maxBytes: options.maxBytes ?? PACKAGE_INTRODUCTION_HTML_MAX_BYTES
          },
          'Invalid preview encoding.'
        )
      })
    }

    return this.withPreviewFile(identity, id, expectedSha256, async (file, path, pending) => {
      const request = { path, ...options }
      const invalidEncoding = 'Invalid preview encoding.'
      const htmlIntroduction = file.name === PACKAGE_HTML_INTRODUCTION_FILENAME
      if (!htmlIntroduction && !pending)
        return readBoundedManagedFilePreview(path, request, invalidEncoding)

      if (htmlIntroduction && file.size > PACKAGE_INTRODUCTION_HTML_MAX_BYTES)
        throw new Error('This HTML introduction is too large to preview.')

      const preview = await this.openIndexedPreview(file, path, htmlIntroduction, pending?.signal)
      try {
        return await readBoundedManagedFilePreviewLease(preview, request, invalidEncoding)
      } finally {
        await preview.close()
      }
    })
  }

  preparePreview(
    identity: SessionPackageRequest,
    id: string,
    expectedSha256: string,
    inspectOnly = false
  ): Promise<PackageAttachmentPreview> {
    return this.withPreviewFile(identity, id, expectedSha256, async (file, path, pending) => {
      if (this.previewClosing) throw new Error('Package attachment preview is closed.')
      const preview = await this.previewCache.prepare(file, path, inspectOnly)
      if (pending && preview.status === 'archive') {
        await registerPendingPreviewCleanup(pending.operationId, pending.pendingId, () =>
          this.previewCache.removePreview(file, path)
        )
      }
      return preview
    })
  }

  async closePreviews(): Promise<void> {
    this.previewClosing = true
    await Promise.allSettled(this.writes.values())
    await this.previewCache.close()
  }

  openPreview(
    identity: SessionPackageRequest,
    id: string,
    expectedSha256: string,
    memberPath?: string
  ): Promise<ManagedPreviewTrustedLease> {
    return this.withPreviewFile(
      identity,
      id,
      expectedSha256,
      async (attachment, attachmentPath, pending) => {
        const member =
          memberPath === undefined
            ? undefined
            : await this.previewCache.member(attachment, dirname(attachmentPath), memberPath)
        return this.openIndexedPreview(
          member ?? attachment,
          member?.diskPath ?? attachmentPath,
          false,
          pending?.signal
        )
      }
    )
  }

  private async openIndexedPreview(
    file: { size: number; sha256: string; mimeType?: string },
    path: string,
    retainContents = false,
    signal?: AbortSignal
  ): Promise<ManagedPreviewTrustedLease> {
    const input = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    )
    try {
      const snapshot = await input.stat({ bigint: true })
      const changed = (): Error => new Error('Package attachment changed. Reopen its preview.')
      const verifyUnchanged = async (): Promise<void> => {
        signal?.throwIfAborted()
        const current = await input.stat({ bigint: true })
        if (!current.isFile() || fileIdentity(current) !== fileIdentity(snapshot)) throw changed()
      }
      if (!snapshot.isFile() || snapshot.size !== BigInt(file.size)) throw changed()
      const hash = createHash('sha256')
      // The bounded HTML preview serves the bytes it hashes, even if an in-place write goes
      // undetected by the filesystem's timestamps.
      const contents = retainContents ? Buffer.alloc(file.size) : undefined
      const bytes = contents ?? Buffer.alloc(Math.min(file.size, 64 * 1024))
      for (let offset = 0; offset < file.size; offset += bytes.length) {
        signal?.throwIfAborted()
        const chunk = bytes.subarray(0, Math.min(bytes.length, file.size - offset))
        await readExactRange(input, chunk, offset)
        hash.update(chunk)
      }
      if (hash.digest('hex') !== file.sha256) throw changed()
      await verifyUnchanged()
      const read: ManagedPreviewTrustedLease['read'] = async (buffer, offset, length, position) => {
        const result = contents
          ? { bytesRead: contents.subarray(position, position + length).copy(buffer, offset) }
          : await input.read(buffer, offset, length, position)
        await verifyUnchanged()
        return result
      }
      return {
        path,
        signal,
        size: file.size,
        snapshot,
        versionToken: Number(snapshot.mtimeNs / 1_000_000n),
        checksum: file.sha256,
        mimeType: file.mimeType ? caseAttachmentPreviewMimeType(file.mimeType) : undefined,
        read,
        readRange: async (begin, end) => {
          if (contents) {
            await verifyUnchanged()
            return contents.subarray(begin, end)
          }
          const buffer = Buffer.alloc(end - begin)
          await readExactRange({ read }, buffer, begin)
          return buffer
        },
        verifyUnchanged,
        close: () => input.close()
      }
    } catch (error) {
      await input.close().catch(() => undefined)
      throw error
    }
  }
  private async publishRemoval(
    identity: SessionPackageRequest,
    dir: string,
    next: PackageAttachmentIndex
  ): Promise<PackageAttachmentIndex> {
    await writeDurableJsonFile(join(dir, 'attachment.json'), JSON.stringify(next))
    this.recovered.delete(dir)
    await this.pruneUnindexed(identity, dir, next)
    return filterInactivePackageIntroduction(next)
  }
  async remove(
    identity: SessionPackageRequest,
    id: string,
    expectedRevision?: number,
    expectedSha256?: string
  ): Promise<PackageAttachmentIndex> {
    const dir = this.directory(identity)
    return this.serial(dir, async () => {
      if (this.exports.has(dir) || this.preparedExports.has(dir))
        throw new Error('This session is being exported. Try again when it finishes.')
      const index = await this.readCurrentIndex(identity, dir, true)
      if (expectedRevision !== undefined && expectedRevision !== index?.revision)
        throw new Error('Package attachments changed. Review the updated selection.')
      const file =
        index && filterInactivePackageIntroduction(index).files.find((row) => row.id === id)
      if (!index || !file) throw new Error('Unknown package attachment.')
      if (expectedSha256 !== undefined && expectedSha256 !== file.sha256)
        throw new Error('Package attachment changed. Select it again to review the latest version.')
      const next = {
        ...index,
        revision: index.revision + 1,
        files: index.files.filter((file) => file.id !== id)
      }
      return this.publishRemoval(identity, dir, next)
    })
  }
  async removeFolder(
    identity: SessionPackageRequest,
    {
      categoryIds,
      remainingCategories,
      attachmentIds
    }: {
      categoryIds: ReadonlySet<string>
      remainingCategories: PackageAttachmentDraft['categories']
      attachmentIds: ReadonlySet<string>
    },
    expectedRevision: number
  ): Promise<PackageAttachmentIndex | null> {
    const dir = this.directory(identity)
    return this.serial(dir, async () => {
      if (this.exports.has(dir) || this.preparedExports.has(dir))
        throw new Error('This session is being exported. Try again when it finishes.')
      const index = await this.readCurrentIndex(identity, dir, true)
      if ((index?.revision ?? 0) !== expectedRevision)
        throw new Error('Package attachments changed. Review the updated selection.')
      for (const id of attachmentIds) {
        const file = index?.files.find((row) => row.id === id)
        if (!file || file.resource || isPackageIntroductionFilename(file.name))
          throw new Error('Package attachment selection is unavailable.')
      }
      // Draft-only folders do not create or advance a stored index.
      if (!index) return null
      // Use the reviewed membership, including branches moved into or out of the
      // folder. Empty folders already pruned from the draft follow their parent.
      const survivors = new Map(remainingCategories.map((c) => [c.id, c]))
      const removed = new Set(categoryIds)
      for (const { id } of index.categories) {
        if (categoryIds.has(id) || survivors.has(id)) continue
        const ancestor = packageAttachmentCategoryPath(index.categories, id).findLast(
          (c) => categoryIds.has(c.id) || survivors.has(c.id)
        )
        if (ancestor && categoryIds.has(ancestor.id)) removed.add(id)
      }
      const kept = index.categories.filter((c) => !removed.has(c.id))
      if (!attachmentIds.size && kept.length === index.categories.length)
        return filterInactivePackageIntroduction(index)
      // Only reparent orphans. Do not publish unrelated draft moves or renames.
      const categories = kept.map((c) => {
        if (!c.parentId || !removed.has(c.parentId)) return c
        const path = packageAttachmentCategoryPath(
          remainingCategories,
          survivors.get(c.id)?.parentId
        )
        const parent = path.findLast((p) => kept.some((saved) => saved.id === p.id))
        return { ...c, parentId: parent?.id }
      })
      const next = packageAttachmentIndexSchema.parse({
        ...index,
        revision: index.revision + 1,
        categories,
        files: index.files
          .filter((file) => !attachmentIds.has(file.id))
          .map((file) =>
            // A file moved out in the draft survives even if the export is cancelled.
            file.categoryId && removed.has(file.categoryId) ? { ...file, categoryId: null } : file
          )
      })
      return this.publishRemoval(identity, dir, next)
    })
  }
  async readLegacyHtml(
    identity: SessionPackageRequest,
    revision: number,
    source: NonNullable<PackageNotePage['source']>
  ): Promise<Buffer> {
    const dir = this.directory(identity)
    return this.serial(dir, async () => {
      const index = await this.readCurrentIndex(identity, dir, true)
      const file = legacyOrdinaryHtml(index)
      if (
        !file ||
        index?.revision !== revision ||
        file.id !== source.id ||
        file.sha256 !== source.sha256
      )
        throw new Error('Package attachments changed. Review the updated selection.')
      return this.verifiedLegacyHtml(dir, file)
    })
  }

  private async verifiedLegacyHtml(
    dir: string,
    file: PackageAttachmentIndex['files'][number]
  ): Promise<Buffer> {
    if (file.size > PACKAGE_INTRODUCTION_HTML_MAX_BYTES)
      throw new Error('This HTML introduction is too large to preview.')
    await assertRegularStoragePath(dir, file.name)
    const preview = await this.openIndexedPreview(file, join(dir, file.name), true)
    try {
      const bytes = await preview.readRange(0, file.size)
      if (!isUtf8(bytes)) throw new Error('Invalid HTML introduction encoding.')
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    } finally {
      await preview.close()
    }
  }

  async selection(
    identity: SessionPackageRequest,
    readOnly: boolean
  ): Promise<
    NonNullable<
      import('../../shared/session-package').PackageSelectionSummary['packageAttachments']
    >
  > {
    const dir = this.directory(identity)
    return this.serial(dir, async () => {
      const stored = await this.readCurrentIndex(identity, dir, true)
      const index = stored && filterInactivePackageIntroduction(stored)
      const note = getPackageIntroduction(index)
      const legacy = !readOnly && legacyOrdinaryHtml(stored)
      const reservedFileCount = stored?.files.filter(
        (file) => !file.resource && file !== note && isPackageIntroductionFilename(file.name)
      ).length
      let introduction: string | undefined
      if (note && note.size <= PACKAGE_NOTE_INLINE_BYTES) {
        const path = await indexedFilePath(dir, note.name, note)
        const html = note.name === PACKAGE_HTML_INTRODUCTION_FILENAME
        const preview = await this.openIndexedPreview(note, path, html)
        try {
          const bytes = await preview.readRange(0, note.size)
          if (!html || isUtf8(bytes))
            introduction = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
        } finally {
          await preview.close()
        }
      }
      const directory = note && index ? await readIntroductionDirectory(dir, index) : undefined
      return {
        index,
        readOnly,
        introduction,
        ...(directory?.layout && { introductionPaths: directory.files.map((file) => file.path) }),
        ...(legacy && { legacyHtmlSource: { id: legacy.id, sha256: legacy.sha256 } }),
        ...(!readOnly && reservedFileCount ? { reservedFileCount } : {})
      }
    })
  }
  // The host owns the source handles. Never register them as export or composer transfers.
  async appendVersions(
    identity: SessionPackageRequest,
    index: PackageAttachmentIndex | null,
    versions: ApprovedAttachmentVersion[],
    assertActive: () => void,
    signal?: AbortSignal
  ): Promise<PackageAttachmentIndex> {
    const draft = packageAttachmentDraftFromIndex(index)
    const sources = new Map<string, ApprovedAttachmentVersion>()
    for (const version of versions) {
      const pendingId = randomUUID()
      const { originalName, size, categoryId } = version
      sources.set(pendingId, version)
      draft.files.push({ pendingId, originalName, size, categoryId, canonicalName: originalName })
    }
    const append = {
      sources,
      assertActive,
      result: undefined as PackageAttachmentIndex | undefined
    }
    await this.commitDraft(identity, '', draft, 'save', undefined, signal, append)
    if (!append.result) throw new Error('Attachment publication was not confirmed.')
    return append.result
  }

  async commit(
    identity: SessionPackageRequest,
    operationId: string,
    draft: PackageAttachmentDraft,
    mode: 'save' | 'lock-for-export' | 'stage-format-change' = 'save',
    prepared?: AsyncIterable<PreparedPackageResource> | Iterable<PreparedPackageResource>,
    signal?: AbortSignal
  ): Promise<PreparedAttachmentExport | undefined> {
    return this.commitDraft(identity, operationId, draft, mode, prepared, signal)
  }

  private async commitDraft(
    identity: SessionPackageRequest,
    operationId: string,
    draft: PackageAttachmentDraft,
    mode: 'save' | 'lock-for-export' | 'stage-format-change' = 'save',
    prepared?: AsyncIterable<PreparedPackageResource> | Iterable<PreparedPackageResource>,
    signal?: AbortSignal,
    append?: {
      sources: Map<string, ApprovedAttachmentVersion>
      assertActive(): void
      result?: PackageAttachmentIndex
    }
  ): Promise<PreparedAttachmentExport | undefined> {
    const dir = this.directory(identity)
    return this.serial(dir, async () => {
      signal?.throwIfAborted()
      if (this.preparedExports.has(dir) || (append && this.exports.has(dir)))
        throw new Error('This session is being exported. Try again when it finishes.')
      const stored = (await this.readCurrentIndex(identity, dir, true)) ?? undefined
      const old = stored && filterInactivePackageIntroduction(stored)
      if ((old?.revision ?? 0) !== draft.baseRevision)
        throw new Error('Package attachments changed. Review the updated selection.')
      const introductionFormat = draft.introductionFormat ?? old?.introductionFormat
      const formatChanged = (introductionFormat ?? 'md') !== getPackageIntroductionFormat(old)
      const legacy = legacyOrdinaryHtml(stored)
      const introductionName = packageIntroductionFilename(introductionFormat ?? 'md')
      const introductionMimeType = introductionFormat === 'html' ? 'text/html' : 'text/markdown'
      const { introduction, introductionPages: pages } = draft
      if (pages !== undefined && (introductionFormat === 'html' || introduction !== undefined))
        throw new Error(
          'Package description pages require Markdown and cannot be combined with a full description.'
        )
      const introductionSize = introduction === undefined ? 0 : Buffer.byteLength(introduction)
      const introductionLimit =
        introductionFormat === 'html' ? PACKAGE_INTRODUCTION_HTML_MAX_BYTES : MAX_UPLOAD_FILE_BYTES
      if (introductionSize > introductionLimit) throw new Error('Package description is too large.')
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await assertRegularStoragePath(
        this.root,
        `uploads/attachment/${identity.projectId}/${identity.sessionId}`
      )
      const oldIds = new Set(draft.files.flatMap((f) => (f.id ? [f.id] : [])))
      const isUnselectedIntroduction = (name: string): boolean =>
        isPackageIntroductionFilename(name) && name !== introductionName
      if (
        old?.files.some(
          (f) =>
            !oldIds.has(f.id) &&
            !isUnselectedIntroduction(f.name) &&
            !(f.name === introductionName && introduction !== undefined)
        )
      )
        throw new Error('Package attachment draft omits an existing file.')
      const incoming = join(dir, '.incoming')
      await mkdir(incoming, { mode: 0o700 })
      const now = new Date().toISOString()
      try {
        const categoryIds = new Map(
          draft.categories.map((c) => [
            c.id,
            old?.categories.some((o) => o.id === c.id) ? c.id : `cat_${randomUUID()}`
          ])
        )
        const categories = draft.categories.map((c) => ({
          ...c,
          id: categoryIds.get(c.id)!,
          ...(c.parentId ? { parentId: categoryIds.get(c.parentId) ?? c.parentId } : {}),
          createdAt: old?.categories.find((o) => o.id === c.id)?.createdAt ?? now
        }))
        const files: PackageAttachmentIndex['files'] = []
        const rows = await Promise.all(
          draft.files.map(async (row) => {
            const upload =
              !row.deleted && row.pendingId
                ? append
                  ? append.sources.get(row.pendingId)
                  : await pendingPackageAttachment(operationId, row.pendingId)
                : undefined
            return { ...row, originalName: upload?.originalName ?? row.originalName, upload }
          })
        )
        const draftNames = packageAttachmentDraftNames(old, rows)
        const stagedIds = new Set<string>()
        const pendingIds = new Map<string, string>()
        for (const row of rows) {
          signal?.throwIfAborted()
          const existing = old?.files.find((f) => f.id === row.id)
          if (row.id && !existing) throw new Error('Unknown package attachment.')
          if (row.deleted) continue
          const { upload } = row
          if (existing?.resource && upload)
            throw new Error('A package resource must be replaced from its resource tab.')
          if (!upload) {
            if (existing && !isUnselectedIntroduction(existing.name))
              files.push({
                ...existing,
                categoryId: row.categoryId
                  ? (categoryIds.get(row.categoryId) ?? row.categoryId)
                  : null
              })
            continue
          }
          const name = draftNames.get(row)!
          const isIntroduction = name === introductionName
          if (isUnselectedIntroduction(name))
            throw new Error('The package description upload format has changed.')
          if (name === PACKAGE_HTML_INTRODUCTION_FILENAME)
            throw new Error('HTML introductions must be submitted as text.')
          if (
            existing &&
            packageAttachmentKey(
              safePackageAttachmentName(isIntroduction ? name : existing.originalName)
            ) !== packageAttachmentKey(safePackageAttachmentName(upload.originalName))
          )
            throw new Error('Invalid package attachment replacement.')
          const id = existing?.id ?? `att_${randomUUID()}`
          const staged = join(incoming, id)
          if ('copyTo' in upload) await upload.copyTo(staged)
          else await linkOrCopyPackageAttachment(upload.path, staged)
          await defaultFileDurability.syncFile(staged)
          const sha256 = await fileChecksum(staged, signal)
          if (sha256 !== upload.checksum) throw new Error('Pending package attachment changed.')
          stagedIds.add(id)
          if (row.pendingId) pendingIds.set(id, row.pendingId)
          files.push({
            id,
            name,
            originalName: upload.originalName,
            categoryId: row.categoryId ? (categoryIds.get(row.categoryId) ?? row.categoryId) : null,
            size: upload.size,
            sha256,
            mimeType: isIntroduction
              ? introductionMimeType
              : upload.mimeType || 'application/octet-stream',
            addedAt: existing?.addedAt ?? now,
            ...(existing ? { updatedAt: now } : {})
          })
        }
        if (pages?.length) {
          const note = files.find((f) => f.name === introductionName)
          if (!note) throw new Error('Unknown package description.')
          const sourceId = pendingIds.get(note.id) ?? note.id
          if (pages.some(({ source }) => source?.id !== sourceId || source.sha256 !== note.sha256))
            throw new Error('Package description changed. Reload its source before applying edits.')
          const staged = join(incoming, note.id)
          const isStaged = stagedIds.has(note.id)
          const source = isStaged ? staged : await indexedFilePath(dir, note.name, note)
          const edited = join(incoming, '.edited-note')
          if ((await fileChecksum(source, signal)) !== note.sha256)
            throw new Error('Package description changed.')
          note.size = await writeEditedNote(source, edited, note.size, pages, signal)
          if (note.size) {
            await defaultFileDurability.syncFile(edited)
            note.sha256 = await fileChecksum(edited, signal)
            note.updatedAt = now
            await rename(edited, staged)
            stagedIds.add(note.id)
          } else files.splice(files.indexOf(note), 1)
        }
        if (formatChanged && legacy) {
          if (introduction === undefined) throw new Error('Missing HTML introduction source.')
          await this.verifiedLegacyHtml(dir, legacy)
        }
        if (introduction !== undefined) {
          const at = files.findIndex((f) => f.name === introductionName)
          const previous =
            at >= 0 ? files.splice(at, 1)[0] : formatChanged ? legacy : getPackageIntroduction(old)
          if (introduction) {
            const id = previous?.id ?? `att_${randomUUID()}`
            const path = join(incoming, id)
            await rm(path, { force: true }) // A pending hard link may already occupy this ID.
            await writeFile(path, introduction, { flag: 'wx', mode: 0o600, signal })
            await defaultFileDurability.syncFile(path)
            stagedIds.add(id)
            files.unshift({
              id,
              name: introductionName,
              originalName: introductionName,
              categoryId: null,
              size: introductionSize,
              sha256: await fileChecksum(path, signal),
              mimeType: introductionMimeType,
              addedAt: previous?.addedAt ?? now,
              ...(previous ? { updatedAt: now } : {})
            })
          }
        }
        const resourceReferences = [...(old?.resourceReferences ?? [])]
        const capacityError = (): Error =>
          new Error('Too many selected package resources. Uncheck some resources and try again.')
        let resourceFileCount = files.filter((file) => file.resource).length
        const names = new Set([
          'attachment.json',
          PACKAGE_NOTE_FILENAME,
          PACKAGE_HTML_INTRODUCTION_FILENAME,
          ...files.map((row) => packageAttachmentKey(row.name))
        ])
        for await (const { archive, wholeSpecialistPackage, ...resource } of prepared ?? []) {
          signal?.throwIfAborted()
          const key = packageResourceKey(resource)
          const at = files.findIndex(
            (file) => file.resource && packageResourceKey(file.resource) === key
          )
          const previous = at < 0 ? undefined : files.splice(at, 1)[0]
          if (previous) resourceFileCount--
          if (!archive) {
            resourceReferences.push(resource)
            continue
          }
          const { fileName, bytes, contentSha256 } = archive
          if (++resourceFileCount > PACKAGE_ATTACHMENT_LIMIT) throw capacityError()
          const id = previous?.id ?? `att_${randomUUID()}`
          const originalName = safePackageAttachmentName(fileName)
          const name =
            previous?.name ??
            (names.has(packageAttachmentKey(originalName))
              ? safePackageAttachmentName(`${id}-${originalName}`)
              : originalName)
          names.add(packageAttachmentKey(name))
          const staged = join(incoming, id)
          await writeFile(staged, bytes, { flag: 'wx', mode: 0o600, signal })
          await defaultFileDurability.syncFile(staged)
          stagedIds.add(id)
          files.push({
            id,
            name,
            originalName,
            categoryId: null,
            resource,
            ...(contentSha256 ? { resourceContentSha256: contentSha256 } : {}),
            ...(wholeSpecialistPackage ? { wholeSpecialistPackage } : {}),
            size: bytes.byteLength,
            sha256: createHash('sha256').update(bytes).digest('hex'),
            mimeType:
              resource.kind === 'connector' && !/\.zip$/i.test(originalName)
                ? 'application/json'
                : /\.(md|markdown)$/i.test(originalName)
                  ? 'text/markdown'
                  : 'application/zip',
            addedAt: previous?.addedAt ?? now,
            ...(previous ? { updatedAt: now } : {})
          })
        }
        if (resourceReferences.length > PACKAGE_ATTACHMENT_LIMIT) throw capacityError()
        // Drafts only include the selected introduction. Keep hidden legacy rows in the journal
        // so recovery retains their bytes until a format switch is committed.
        if (stored && !formatChanged) {
          for (const [position, file] of stored.files.entries()) {
            if (!isUnselectedIntroduction(file.name)) continue
            files.splice(
              position,
              0,
              file.categoryId && !categoryIds.has(file.categoryId)
                ? { ...file, categoryId: null }
                : file
            )
          }
        }
        const entry = files.find((file) => file.name === introductionName)
        const uploads = entry ? draft.folderUploads : undefined
        const conflict = files.find((file) => packageAttachmentKey(file.name) === 'introduction')
        if (
          conflict &&
          (stagedIds.has(conflict.id) || uploads || (entry && stagedIds.has(entry.id)))
        )
          throw new Error('The name “introduction” is reserved. Rename the file and try again.')
        const previous =
          old && getPackageIntroduction(old) && !conflict
            ? await readIntroductionDirectory(dir, old, signal)
            : undefined
        const assets = uploads === undefined && !formatChanged ? previous?.files : uploads
        if (entry && assets?.length) {
          const selected = files.filter(
            (file) =>
              !isUnselectedIntroduction(file.name) &&
              (!file.resource ||
                !draft.excludedResourceKeys?.includes(packageResourceKey(file.resource)))
          )
          if (selected.length + assets.length > PACKAGE_MAX_ATTACHMENT_ENTRIES)
            throw new Error('Session package exceeds the entry limit.')
        }
        const flatten = uploads === null && !!previous?.layout
        if (flatten && entry && !stagedIds.has(entry.id)) {
          const source = await indexedFilePath(dir, entry.name, entry)
          await linkOrCopyPackageAttachment(source, join(incoming, entry.id))
          stagedIds.add(entry.id)
        }
        const stagedDirectory =
          !!entry &&
          !conflict &&
          (uploads != null ||
            (uploads === undefined &&
              !formatChanged &&
              !!previous?.layout &&
              (previous.layout !== 'nested' || stagedIds.has(entry.id))))
        if (uploads && !validIntroductionAssets(uploads, introductionFormat ?? 'md'))
          throw new Error('Invalid introduction assets.')
        if (stagedDirectory) {
          const folder = join(incoming, 'introduction')
          await mkdir(folder, { mode: 0o700 })
          const target = join(folder, entry.name)
          if (stagedIds.delete(entry.id)) await rename(join(incoming, entry.id), target)
          else
            await linkOrCopyPackageAttachment(await indexedFilePath(dir, entry.name, entry), target)
          for (const asset of assets ?? []) {
            signal?.throwIfAborted()
            const staged = join(folder, asset.path)
            await mkdir(dirname(staged), { recursive: true, mode: 0o700 })
            if ('pendingId' in asset && typeof asset.pendingId === 'string') {
              const upload = await pendingPackageAttachment(operationId, asset.pendingId)
              if (
                asset.size !== upload.size ||
                asset.path.split('/').at(-1) !== upload.originalName.normalize('NFC')
              )
                throw new Error('Pending introduction asset changed.')
              await linkOrCopyPackageAttachment(upload.path, staged)
              if ((await fileChecksum(staged, signal)) !== upload.checksum)
                throw new Error('Pending introduction asset changed.')
            } else {
              await assertRegularStoragePath(dir, 'introduction/' + asset.path)
              await linkOrCopyPackageAttachment(join(dir, 'introduction', asset.path), staged)
            }
            await defaultFileDurability.syncFile(staged)
            await defaultFileDurability.syncDirectory(dirname(staged))
          }
          await defaultFileDurability.syncDirectory(folder)
        }
        const index = packageAttachmentIndexSchema.parse({
          schemaVersion: 1,
          ...identity,
          revision: draft.baseRevision + 1,
          ...(introductionFormat && (formatChanged || !legacy) ? { introductionFormat } : {}),
          categories,
          files,
          ...(resourceReferences.length ? { resourceReferences } : {})
        })
        if (
          stagedDirectory ||
          flatten ||
          !stored ||
          JSON.stringify(stored) !== JSON.stringify({ ...index, revision: stored.revision })
        ) {
          await defaultFileDurability.syncDirectory(incoming)
          signal?.throwIfAborted()
          if (mode === 'stage-format-change' && (formatChanged || stagedDirectory || flatten)) {
            await writeDurableJsonFile(join(incoming, 'index.json'), JSON.stringify(index))
            signal?.throwIfAborted()
            this.preparedExports.add(dir)
            const revision = draft.baseRevision
            let finished = false
            const finish = async (publish: boolean): Promise<void> =>
              this.serial(dir, async () => {
                if (finished) {
                  if (publish) await this.recover(identity, dir)
                  return
                }
                if (publish) {
                  const current = await optional(readIndex(dir, 'attachment.json'))
                  if ((current?.revision ?? 0) !== revision)
                    throw new Error('Package attachments changed. Review the updated selection.')
                  await retryFileReplacement(() =>
                    rename(join(incoming, 'index.json'), join(dir, '.commit.json'))
                  )
                }
                finished = true
                this.preparedExports.delete(dir)
                this.recovered.delete(dir)
                await this.recover(identity, dir)
              })
            return {
              index,
              stagedIds,
              stagedDirectory,
              publish: () => finish(true),
              discard: () => finish(false)
            }
          }
          append?.assertActive()
          await writeDurableJsonFile(join(dir, '.commit.json'), JSON.stringify(index))
          if (append) append.result = filterInactivePackageIntroduction(index)
        }
      } finally {
        if (!this.preparedExports.has(dir)) {
          this.recovered.delete(dir)
          await this.recover(identity, dir)
        }
      }
      if (mode !== 'save') this.exports.add(dir)
      return undefined
    })
  }
}

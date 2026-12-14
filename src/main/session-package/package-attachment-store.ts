import { linkOrCopyPackageAttachment } from './package-attachment-snapshot'
import { constants, createReadStream } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdir, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import {
  defaultFileDurability,
  readFileWithinLimit,
  writeDurableJsonFile
} from '@aipoch/durable-files'
import { createLogger, errorLogFields } from '@aipoch/diagnostics/node'
import {
  PACKAGE_ATTACHMENT_LIMIT,
  PACKAGE_NOTE_FILENAME,
  PACKAGE_NOTE_INLINE_BYTES,
  type PackageNotePage,
  packageAttachmentDraftNames,
  packageAttachmentFolderContents,
  packageAttachmentIndexSchema,
  packageAttachmentKey,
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
import { assertRegularStoragePath } from '../artifacts/provenance-storage'
import { assertPathInsideRoot } from '../uploads/storage-helpers'
import { pendingPackageAttachment } from '../uploads/package-attachment-pending'
import { fileChecksum, PACKAGE_MAX_JSON_BYTES } from './archive'
import { MAX_UPLOAD_FILE_BYTES } from '../../shared/uploads'
import { PackageAttachmentPreviewCache } from './package-attachment-preview'
import { fileIdentity } from './materialize'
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
export type PreparedPackageResource = PackageResource & {
  archive?: { fileName: string; bytes: Uint8Array; contentSha256?: string }
  wholeSpecialistPackage?: true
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
  pages: PackageNotePage[]
): Promise<number> {
  const output = await open(destination, 'wx', 0o600)
  async function* contents(): AsyncGenerator<Buffer> {
    let offset = 0
    let editedSize = size
    for (const page of [...pages].sort((a, b) => a.offset - b.offset)) {
      if (page.offset < offset || page.end > size)
        throw new Error('Invalid package description edit range.')
      const text = Buffer.from(page.text)
      editedSize += text.length - (page.end - page.offset)
      if (editedSize > MAX_UPLOAD_FILE_BYTES) throw new Error('Package description is too large.')
      if (offset < page.offset)
        yield* createReadStream(source, { start: offset, end: page.offset - 1 })
      yield text
      offset = page.end
    }
    if (offset < size) yield* createReadStream(source, { start: offset, end: size - 1 })
  }
  try {
    await pipeline(contents(), output.createWriteStream())
    return (await stat(destination)).size
  } finally {
    await output.close()
  }
}
export class PackageAttachmentStore {
  private readonly previewCache = new PackageAttachmentPreviewCache()
  private previewClosing = false
  private readonly exports = new Set<string>()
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
    const key = `uploads/attachment/${identity.projectId}/${identity.sessionId}`
    if (!(await optional(assertRegularStoragePath(this.root, key).then(() => true)))) return
    if (this.recovered.has(dir)) return
    const journal = await optional(readIndex(dir, '.commit.json'))
    const incoming = join(dir, '.incoming')
    if (journal) {
      if (journal.projectId !== identity.projectId || journal.sessionId !== identity.sessionId)
        throw new Error('Invalid package attachment journal owner.')
      for (const file of journal.files) {
        if (await optional(assertRegularStoragePath(dir, `.incoming/${file.id}`).then(() => true)))
          await rename(join(incoming, file.id), join(dir, file.name))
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
      ...this.previewCache.keep(dir, index?.files ?? []),
      ...(index?.files.map((f) => packageAttachmentKey(f.name)) ?? [])
    ])
    try {
      for (const name of await readdir(dir))
        if (!keep.has(packageAttachmentKey(name)))
          await rm(join(dir, name), { recursive: true, force: true })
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
  async removeSession(identity: SessionPackageRequest): Promise<void> {
    const dir = this.directory(identity)
    const key = `uploads/attachment/${identity.projectId}/${identity.sessionId}`
    await this.serial(dir, async () => {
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
    dir: string
  ): Promise<PackageAttachmentIndex | null> {
    await this.recover(identity, dir)
    const index = await optional(readIndex(dir, 'attachment.json'))
    if (index && (index.projectId !== identity.projectId || index.sessionId !== identity.sessionId))
      throw new Error('Package attachment ownership mismatch.')
    return index ?? null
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
      await assertRegularStoragePath(
        this.root,
        `uploads/attachment/${identity.projectId}/${identity.sessionId}/${file.name}`
      )
      return read(file, join(dir, file.name))
    })
  }

  preparePreview(
    identity: SessionPackageRequest,
    id: string,
    expectedSha256: string
  ): Promise<PackageAttachmentPreview> {
    return this.withFile(identity, id, expectedSha256, (file, path) => {
      if (this.previewClosing) throw new Error('Package attachment preview is closed.')
      return this.previewCache.prepare(file, path)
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
    return this.withFile(identity, id, expectedSha256, async (attachment, attachmentPath) => {
      const member =
        memberPath === undefined
          ? undefined
          : await this.previewCache.member(attachment, this.directory(identity), memberPath)
      const file = member ?? attachment
      const path = member?.diskPath ?? attachmentPath
      const input = await open(
        path,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
      )
      try {
        const snapshot = await input.stat({ bigint: true })
        const changed = (): Error => new Error('Package attachment changed. Reopen its preview.')
        const verifyUnchanged = async (): Promise<void> => {
          const current = await input.stat({ bigint: true })
          if (!current.isFile() || fileIdentity(current) !== fileIdentity(snapshot)) throw changed()
        }
        if (!snapshot.isFile() || snapshot.size !== BigInt(file.size)) throw changed()
        const hash = createHash('sha256')
        const bytes = Buffer.alloc(Math.min(file.size, 64 * 1024))
        for (let offset = 0; offset < file.size; offset += bytes.length) {
          const chunk = bytes.subarray(0, Math.min(bytes.length, file.size - offset))
          await readExactRange(input, chunk, offset)
          hash.update(chunk)
        }
        if (hash.digest('hex') !== file.sha256) throw changed()
        await verifyUnchanged()
        const read: ManagedPreviewTrustedLease['read'] = async (...args) => {
          const result = await input.read(...args)
          await verifyUnchanged()
          return result
        }
        return {
          path,
          size: file.size,
          snapshot,
          versionToken: Number(snapshot.mtimeNs / 1_000_000n),
          checksum: file.sha256,
          mimeType: member ? undefined : caseAttachmentPreviewMimeType(attachment.mimeType),
          read,
          readRange: async (begin, end) => {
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
    })
  }
  private async publishRemoval(
    identity: SessionPackageRequest,
    dir: string,
    next: PackageAttachmentIndex
  ): Promise<PackageAttachmentIndex> {
    await writeDurableJsonFile(join(dir, 'attachment.json'), JSON.stringify(next))
    this.recovered.delete(dir)
    await this.pruneUnindexed(identity, dir, next)
    return next
  }
  async remove(
    identity: SessionPackageRequest,
    id: string,
    expectedRevision?: number,
    expectedSha256?: string
  ): Promise<PackageAttachmentIndex> {
    const dir = this.directory(identity)
    return this.serial(dir, async () => {
      if (this.exports.has(dir))
        throw new Error('This session is being exported. Try again when it finishes.')
      const index = await this.readCurrentIndex(identity, dir)
      if (expectedRevision !== undefined && expectedRevision !== index?.revision)
        throw new Error('Package attachments changed. Review the updated selection.')
      const file = index?.files.find((row) => row.id === id)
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
    { categoryId, attachmentIds }: { categoryId: string; attachmentIds: ReadonlySet<string> },
    expectedRevision: number
  ): Promise<PackageAttachmentIndex | null> {
    const dir = this.directory(identity)
    return this.serial(dir, async () => {
      if (this.exports.has(dir))
        throw new Error('This session is being exported. Try again when it finishes.')
      const index = await this.readCurrentIndex(identity, dir)
      if ((index?.revision ?? 0) !== expectedRevision)
        throw new Error('Package attachments changed. Review the updated selection.')
      for (const id of attachmentIds) {
        const file = index?.files.find((row) => row.id === id)
        if (!file || file.resource || file.name === PACKAGE_NOTE_FILENAME)
          throw new Error('Package attachment selection is unavailable.')
      }
      // Draft-only folders do not create or advance a stored index.
      if (!index) return null
      // Empty descendants may already have been removed in the draft.
      const { categoryIds } = packageAttachmentFolderContents(index, categoryId)
      if (!attachmentIds.size && !categoryIds.size) return index
      const next = packageAttachmentIndexSchema.parse({
        ...index,
        revision: index.revision + 1,
        categories: index.categories.filter((c) => !categoryIds.has(c.id)),
        files: index.files
          .filter((file) => !attachmentIds.has(file.id))
          .map((file) =>
            // A file moved out in the draft survives even if the export is cancelled.
            file.categoryId && categoryIds.has(file.categoryId)
              ? { ...file, categoryId: null }
              : file
          )
      })
      return this.publishRemoval(identity, dir, next)
    })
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
      const index = await this.readCurrentIndex(identity, dir)
      const note = index?.files.find((f) => f.name === PACKAGE_NOTE_FILENAME)
      let markdown: string | undefined
      if (note && note.size <= PACKAGE_NOTE_INLINE_BYTES) {
        await assertRegularStoragePath(dir, note.name)
        markdown = await readFileWithinLimit(join(dir, note.name), note.size)
      }
      return { index, readOnly, markdown }
    })
  }
  async commit(
    identity: SessionPackageRequest,
    operationId: string,
    draft: PackageAttachmentDraft,
    lockForExport = false,
    prepared?: AsyncIterable<PreparedPackageResource> | Iterable<PreparedPackageResource>
  ): Promise<void> {
    if (draft.markdown && Buffer.byteLength(draft.markdown) > MAX_UPLOAD_FILE_BYTES)
      throw new Error('Package description is too large.')
    const dir = this.directory(identity)
    await this.serial(dir, async () => {
      await this.recover(identity, dir)
      const old = await optional(readIndex(dir, 'attachment.json'))
      if ((old?.revision ?? 0) !== draft.baseRevision)
        throw new Error('Package attachments changed. Review the updated selection.')
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await assertRegularStoragePath(
        this.root,
        `uploads/attachment/${identity.projectId}/${identity.sessionId}`
      )
      const oldIds = new Set(draft.files.flatMap((f) => (f.id ? [f.id] : [])))
      if (old?.files.some((f) => !oldIds.has(f.id)))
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
                ? await pendingPackageAttachment(operationId, row.pendingId)
                : undefined
            return { ...row, originalName: upload?.originalName ?? row.originalName, upload }
          })
        )
        const draftNames = packageAttachmentDraftNames(old, rows)
        for (const row of rows) {
          const existing = old?.files.find((f) => f.id === row.id)
          if (row.id && !existing) throw new Error('Unknown package attachment.')
          if (row.deleted) continue
          const { upload } = row
          if (existing?.resource && upload)
            throw new Error('A package resource must be replaced from its resource tab.')
          if (!upload) {
            if (existing)
              files.push({
                ...existing,
                categoryId: row.categoryId
                  ? (categoryIds.get(row.categoryId) ?? row.categoryId)
                  : null
              })
            continue
          }
          const name = draftNames.get(row)!
          if (
            existing &&
            packageAttachmentKey(safePackageAttachmentName(existing.originalName)) !==
              packageAttachmentKey(safePackageAttachmentName(upload.originalName))
          )
            throw new Error('Invalid package attachment replacement.')
          const id = existing?.id ?? `att_${randomUUID()}`
          const staged = join(incoming, id)
          await linkOrCopyPackageAttachment(upload.path, staged)
          await defaultFileDurability.syncFile(staged)
          const sha256 = await fileChecksum(staged)
          if (sha256 !== upload.checksum) throw new Error('Pending package attachment changed.')
          files.push({
            id,
            name,
            originalName: upload.originalName,
            categoryId: row.categoryId ? (categoryIds.get(row.categoryId) ?? row.categoryId) : null,
            size: upload.size,
            sha256,
            mimeType: upload.mimeType || 'application/octet-stream',
            addedAt: existing?.addedAt ?? now,
            ...(existing ? { updatedAt: now } : {})
          })
        }
        if (draft.markdownPages?.length && draft.markdown === undefined) {
          const note = files.find((f) => f.name === PACKAGE_NOTE_FILENAME)
          if (!note) throw new Error('Unknown package description.')
          const staged = join(incoming, note.id)
          const row = rows.find(
            (f) =>
              !f.deleted &&
              !old?.files.some((file) => file.id === f.id && file.resource) &&
              packageAttachmentKey(safePackageAttachmentName(f.originalName)) ===
                PACKAGE_NOTE_FILENAME
          )
          if (!row?.pendingId) await assertRegularStoragePath(dir, note.name)
          const source = row?.pendingId ? staged : join(dir, note.name)
          const edited = join(incoming, '.edited-note')
          if ((await fileChecksum(source)) !== note.sha256)
            throw new Error('Package description changed.')
          note.size = await writeEditedNote(source, edited, note.size, draft.markdownPages)
          if (note.size) {
            await defaultFileDurability.syncFile(edited)
            note.sha256 = await fileChecksum(edited)
            note.updatedAt = now
            await rename(edited, staged)
          } else files.splice(files.indexOf(note), 1)
        }
        if (draft.markdown !== undefined) {
          const at = files.findIndex((f) => f.name === PACKAGE_NOTE_FILENAME)
          const previous = at < 0 ? undefined : files.splice(at, 1)[0]
          if (draft.markdown) {
            const id = previous?.id ?? `att_${randomUUID()}`
            const path = join(incoming, id)
            await rm(path, { force: true }) // A pending hard link may already occupy this ID.
            await writeFile(path, draft.markdown, { flag: 'wx', mode: 0o600 })
            await defaultFileDurability.syncFile(path)
            files.unshift({
              id,
              name: PACKAGE_NOTE_FILENAME,
              originalName: PACKAGE_NOTE_FILENAME,
              categoryId: null,
              size: Buffer.byteLength(draft.markdown),
              sha256: await fileChecksum(path),
              mimeType: 'text/markdown',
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
          ...files.map((row) => packageAttachmentKey(row.name))
        ])
        for await (const { archive, wholeSpecialistPackage, ...resource } of prepared ?? []) {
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
          await writeFile(staged, bytes, { flag: 'wx', mode: 0o600 })
          await defaultFileDurability.syncFile(staged)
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
        const index = packageAttachmentIndexSchema.parse({
          schemaVersion: 1,
          ...identity,
          revision: draft.baseRevision + 1,
          categories,
          files,
          ...(resourceReferences.length ? { resourceReferences } : {})
        })
        if (!old || JSON.stringify(old) !== JSON.stringify({ ...index, revision: old.revision })) {
          await defaultFileDurability.syncDirectory(incoming)
          await writeDurableJsonFile(join(dir, '.commit.json'), JSON.stringify(index))
        }
      } finally {
        this.recovered.delete(dir)
        await this.recover(identity, dir)
      }
      if (lockForExport) this.exports.add(dir)
    })
  }
}

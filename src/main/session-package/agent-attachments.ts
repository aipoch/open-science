import { createHash } from 'node:crypto'
import type { z } from 'zod'
import type { SessionAttachmentReview } from '../../shared/acp-permission-contract'
import {
  getPackageIntroduction,
  isPackageAttachmentName,
  isPackageIntroductionFilename,
  packageAttachmentCategoryPath,
  packageAttachmentKey,
  PACKAGE_ATTACHMENT_FILE_LIMIT,
  safePackageAttachmentName,
  type PackageAttachmentIndex
} from '../../shared/package-attachment'
import { MAX_UPLOAD_FILE_BYTES } from '../../shared/uploads'
import { attachmentTools, type AttachmentMethod } from '../artifacts/attachment-tools'
import type {
  ArtifactProducerInputScope,
  ManagedFileVersionReadPort,
  ManagedFileReadLease
} from '../managed-file-versions/read-port'
import type { ManagedFileIndexRepository } from '../project-files/repository'
import type { PackageAttachmentStore, ApprovedAttachmentVersion } from './package-attachment-store'

type Scope = ArtifactProducerInputScope & { projectId: string }
type Identity = { projectId: string; sessionId: string }
type Addition = z.infer<typeof attachmentTools.add_session_attachment.inputSchema>['files'][number]
type Options = {
  store: PackageAttachmentStore
  versions: ManagedFileVersionReadPort
  catalog: Pick<ManagedFileIndexRepository, 'readHostArtifactCatalog'>
  session(id: Identity): Promise<string>
  approve(sessionId: string, review: SessionAttachmentReview, signal: AbortSignal): Promise<boolean>
  write<T>(id: Identity, operation: () => Promise<T>): Promise<T>
  changed(projectId: string): void
}
export type SessionAttachmentHandler = (
  method: AttachmentMethod,
  input: unknown,
  scope: Scope,
  signal: AbortSignal
) => Promise<unknown>

class AttachmentError extends Error {}

type Receipt = { id: string; name: string; categoryId: string | null }
const filesOf = (index: PackageAttachmentIndex | null): PackageAttachmentIndex['files'] =>
  index?.files ?? []
const pathOf = (index: PackageAttachmentIndex | null, id: string | null): string[] =>
  packageAttachmentCategoryPath(index?.categories ?? [], id).map((c) => c.name)
const receipt = (f: PackageAttachmentIndex['files'][number]): Receipt => ({
  id: f.id,
  name: f.originalName,
  categoryId: f.categoryId
})

function list(
  index: PackageAttachmentIndex | null,
  identity: Identity,
  raw: unknown
): Record<string, unknown> {
  const { cursor, limit = 50 } = attachmentTools.list_session_attachments.inputSchema.parse(raw)
  const revision = index?.revision ?? 0
  const key = createHash('sha256')
    .update(JSON.stringify([identity, revision]))
    .digest('base64url')
  const offset = cursor ? Number(cursor.split('.')[1]) : 0
  const files = filesOf(index)
  if (
    cursor != null &&
    (cursor !== key + '.' + offset ||
      !Number.isSafeInteger(offset) ||
      offset < 1 ||
      offset >= files.length)
  )
    throw new AttachmentError('Invalid or stale attachment cursor. Refresh from the first page.')
  const intro = getPackageIntroduction(index)
  return {
    revision,
    readOnly: false,
    total: files.length,
    categories: index?.categories.map(({ id, name, parentId }) => ({ id, name, parentId })) ?? [],
    resourceReferenceCount: index?.resourceReferences?.length ?? 0,
    resourceReferences: index?.resourceReferences?.map(({ kind, name }) => ({ kind, name })) ?? [],
    files: files.slice(offset, offset + limit).map((f) => ({
      ...receipt(f),
      categoryPath: pathOf(index, f.categoryId),
      size: f.size,
      mimeType: f.mimeType,
      addedAt: f.addedAt,
      updatedAt: f.updatedAt,
      kind: f === intro ? 'introduction' : f.resource ? 'resource' : 'file',
      ...(f.resource ? { resource: { kind: f.resource.kind, name: f.resource.name } } : {})
    })),
    nextCursor: offset + limit < files.length ? key + '.' + (offset + limit) : null
  }
}

async function openSource(
  options: Options,
  scope: Scope,
  { kind, versionId }: Addition['source']
): Promise<ManagedFileReadLease> {
  scope.assertActive()
  const { projectId, appSessionId } = scope
  const [entry] = await options.catalog.readHostArtifactCatalog({ projectId, versionId })
  const lease =
    entry?.sessionId === appSessionId && entry.source === kind
      ? await options.versions.openVersion(
          { projectId, source: kind, fileId: entry.sourceFileId },
          versionId
        )
      : !entry && kind === 'artifact'
        ? await options.versions.openProducerVersion(projectId, versionId, scope)
        : undefined
  if (
    !lease ||
    lease.logicalFile.sessionId !== appSessionId ||
    lease.logicalFile.projectId !== projectId ||
    lease.logicalFile.source !== kind ||
    lease.version.id !== versionId
  ) {
    await lease?.close()
    throw new AttachmentError(
      'Source version unavailable in this Session. Ask the user to select the file again.'
    )
  }
  return lease
}

async function prepare(
  options: Options,
  scope: Scope,
  index: PackageAttachmentIndex | null,
  files: Addition[]
): Promise<{
  additions: ApprovedAttachmentVersion[]
  existing: Receipt[]
  review: SessionAttachmentReview['files']
}> {
  const additions: ApprovedAttachmentVersion[] = []
  const existing: Receipt[] = []
  const review: SessionAttachmentReview['files'] = []
  for (const { source, categoryId = null } of files) {
    if (categoryId !== null && !index?.categories.some((c) => c.id === categoryId))
      throw new AttachmentError('Unknown attachment folder.')
    const lease = await openSource(options, scope, source)
    const { version, size } = lease
    await lease.close()
    const originalName = (version.originalFilename || version.filename).normalize('NFC')
    const key = packageAttachmentKey(originalName)
    if (
      !isPackageAttachmentName(originalName) ||
      isPackageIntroductionFilename(originalName) ||
      key === 'introduction' ||
      size > MAX_UPLOAD_FILE_BYTES
    )
      throw new AttachmentError('Reserved or invalid attachment name or size.')
    const checksum = version.checksum
    const conflict = (): AttachmentError =>
      new AttachmentError('Attachment name, content or folder conflicts. No files added.')
    const match = filesOf(index).find(
      (f) =>
        packageAttachmentKey(f.name) === key ||
        packageAttachmentKey(safePackageAttachmentName(f.originalName)) === key ||
        f.sha256 === checksum
    )
    if (match) {
      if (
        match.resource ||
        match.originalName !== originalName ||
        match.sha256 !== checksum ||
        match.categoryId !== categoryId
      )
        throw conflict()
      existing.push(receipt(match))
    } else {
      const duplicate = additions.find(
        (f) => packageAttachmentKey(f.originalName) === key || f.checksum === checksum
      )
      if (duplicate) {
        if (
          duplicate.originalName !== originalName ||
          duplicate.checksum !== checksum ||
          duplicate.categoryId !== categoryId
        )
          throw conflict()
        continue
      }
      additions.push({
        originalName,
        size,
        checksum,
        mimeType: version.contentType || 'application/octet-stream',
        categoryId,
        async copyTo(dest) {
          const current = await openSource(options, scope, source)
          try {
            if (
              current.version.checksum !== checksum ||
              (current.version.originalFilename || current.version.filename).normalize('NFC') !==
                originalName ||
              current.version.versionNumber !== version.versionNumber ||
              current.size !== size ||
              current.logicalFile.id !== lease.logicalFile.id
            )
              throw new AttachmentError('Approved version changed.')
            scope.assertActive()
            await current.copyTo(dest, { exclusive: true })
            await current.verifyUnchanged()
          } finally {
            await current.close()
          }
        }
      })
    }
    review.push({
      name: originalName,
      kind: source.kind,
      version: version.versionNumber,
      size,
      folders: pathOf(index, categoryId),
      existing: !!match
    })
  }
  if (
    filesOf(index).filter((f) => !f.resource).length + additions.length >
    PACKAGE_ATTACHMENT_FILE_LIMIT
  )
    throw new AttachmentError('Attachment file limit exceeded.')
  return { additions, existing, review }
}

export function createSessionAttachmentHandler(options: Options): SessionAttachmentHandler {
  return async (method, input, scope, signal) => {
    const identity = { projectId: scope.projectId, sessionId: scope.appSessionId }
    try {
      scope.assertActive()
      const sessionTitle = await options.session(identity)
      const index = await options.store.read(identity)
      scope.assertActive()
      if (method === 'list_session_attachments') return list(index, identity, input)
      const { files } = attachmentTools.add_session_attachment.inputSchema.parse(input)
      const { additions, existing, review } = await prepare(options, scope, index, files)
      scope.assertActive()
      if (!additions.length)
        return { status: 'already_present', existing, revision: index?.revision }
      const decisionSignal = AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)])
      const approved = await options.approve(
        identity.sessionId,
        { sessionTitle, files: review },
        decisionSignal
      )
      decisionSignal.throwIfAborted()
      if (!approved)
        return {
          status: 'declined',
          message: 'No files added. Do not retry without a new explicit user request.'
        }
      const next = await options.write(identity, async () => {
        await options.session(identity)
        scope.assertActive()
        return options.store.appendVersions(identity, index, additions, scope.assertActive, signal)
      })
      options.changed(identity.projectId)
      const ids = new Set(filesOf(index).map((f) => f.id))
      return {
        status: 'saved',
        revision: next.revision,
        existing,
        added: next.files.filter((f) => !ids.has(f.id)).map(receipt)
      }
    } catch (error) {
      // Never return storage paths, database diagnostics or untrusted input to a tool caller.
      if (error instanceof AttachmentError) throw error
      if (
        error instanceof Error &&
        /^(Package attachments changed\.|This session is being exported\.)/.test(error.message)
      )
        throw new AttachmentError(
          'Attachments changed or export in progress. Review the current list before requesting approval again.'
        )
      throw new AttachmentError(
        'Session attachment operation unavailable. Check saved attachments before retrying. Do not assume success.'
      )
    }
  }
}

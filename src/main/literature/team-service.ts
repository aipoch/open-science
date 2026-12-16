import { randomUUID } from 'node:crypto'
import { gzip, gunzip } from 'node:zlib'
import { promisify } from 'node:util'
import { readFile, readdir, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { exportJournalBundle, importJournalBundle } from '@aipoch/journal-catalog/files'
import {
  journalBundleSchema,
  type JournalBundle,
  type JournalDataset
} from '@aipoch/journal-catalog/contracts'
import type { LiteratureCitationStyleLibrary } from '@aipoch/literature-citations'
import { LITERATURE_CSL_MAX_BYTES } from '@aipoch/literature-citations/contracts'
import { literaturePublicationCheckSnapshotSchema } from '@aipoch/literature-discovery/contracts'
import { createLogger } from '@aipoch/diagnostics/node'
import type { Prisma, PrismaClient } from '@prisma/client'
import { literatureOverviewSource } from '../../shared/literature-overview'
import {
  TEAM_LITERATURE_FILE_LIMITS,
  teamLiteratureConflictDetailSchema,
  teamLiteratureRequestSchema,
  teamLiteratureServerErrorSchema,
  type TeamLiteratureAttachment,
  type TeamLiteratureCitationStyle,
  type TeamLiteratureItemDetail,
  type TeamLiteratureJournalDataset,
  type TeamLiteratureRequest,
  type TeamLiteratureResponse,
  type TeamLiteratureResult,
  type TeamLiteratureWireResponse
} from '../../shared/team-literature'
import { buildTeamConnectionKey } from '../../shared/team-cases'
import { normalizeTeamServerUrl, TeamApiError, type TeamView } from '../../shared/team'
import { DEFAULT_UPLOAD_PROJECT_ID, PENDING_UPLOAD_SESSION_ID } from '../../shared/uploads'
import type { TeamAccountOwner } from '../settings/team-account-owner'
import type { TeamLiteratureApiRequest } from '../settings/team-api'
import type { ContentRepository } from '../storage/content-repository'
import type { UploadRepository } from '../uploads/repository'
import type { LiteratureCatalog } from './catalog'
import type { JournalAttributes } from './journal-attributes'
import type { LiteratureOverviewStore } from './overview'
import {
  cacheTeamBlob,
  cacheTeamStyle,
  digest,
  hasTeamFile,
  hasVerifiedTeamFile,
  inspectTeamFile,
  TeamLiteratureFailure,
  type TeamBlobDownload
} from './team-files'
import {
  sharedLiteratureObject,
  toLocalLiteratureItem,
  toLocalLiteratureOverviews,
  toLocalLiteratureSources,
  toSharedLiteratureItem,
  toSharedLiteratureSources
} from './team-metadata'

const log = createLogger('team-literature')
const compress = promisify(gzip)
const decompress = promisify(gunzip)
const bundleMaxDecodedBytes = 256 * 1024 * 1024
const readableActions = new Set<TeamLiteratureRequest['action']>([
  'summary',
  'list',
  'get',
  'lookup'
])

type Run = {
  teamScopeKey: string
  orgId: string
  serverUrl: string
  root: string
  signal: AbortSignal
}
type Request<Action extends TeamLiteratureRequest['action']> = Extract<
  TeamLiteratureRequest,
  { action: Action }
>

type Dependencies = {
  teamAccountOwner: Pick<TeamAccountOwner, 'getView' | 'teamLiterature'>
  getPrismaClient: () => Promise<PrismaClient>
  getStorageRoot: () => string
  literatureCatalog: Pick<
    LiteratureCatalog,
    'get' | 'sources' | 'importLinkedItem' | 'applyMetadata' | 'attachContent' | 'transact'
  >
  journalAttributes: Pick<JournalAttributes, 'run' | 'importTeamDataset' | 'removeTeamDatasets'>
  citationStyles: Pick<LiteratureCitationStyleLibrary, 'importTeamCopy'>
  overviews: Pick<LiteratureOverviewStore, 'replaceShared'>
  contentRepository: Pick<ContentRepository, 'openLease' | 'withPublishedContent'>
  uploads: Pick<UploadRepository, 'resolveManagedUploadPath'>
  onChanged?: (kind: 'connection' | 'resources' | 'library') => void
  download: TeamBlobDownload
}

export function buildTeamLiteratureScopeKey(serverUrl: string, orgId: string): string {
  return digest(normalizeTeamServerUrl(serverUrl) + '\0' + orgId)
}

function activeScope(view: TeamView): string | null {
  return view.state === 'authenticated' && view.serverUrl && view.orgId && view.accountId
    ? buildTeamLiteratureScopeKey(view.serverUrl, view.orgId)
    : null
}

function failure(error: unknown): Extract<TeamLiteratureResult, { ok: false }> {
  if (error instanceof TeamLiteratureFailure) return { ok: false, error: error.code }
  if (error instanceof TeamApiError) {
    if (
      error.code === 'cancelled' ||
      error.code === 'network' ||
      (error.code === 'timeout' && !error.reason) ||
      error.code === 'invalid-response'
    )
      return { ok: false, error: error.code }
    const serverError = teamLiteratureServerErrorSchema.safeParse(error.reason)
    if (serverError.success) {
      const conflict =
        serverError.data === 'REVISION_CONFLICT'
          ? teamLiteratureConflictDetailSchema.safeParse(error.details)
          : undefined
      return {
        ok: false,
        error: serverError.data,
        ...(conflict?.success ? { conflict: conflict.data } : {})
      }
    }
    if (error.status === 401 || error.status === 403 || (!error.status && error.code === 'expired'))
      return { ok: false, error: 'unavailable' }
  }
  return { ok: false, error: 'unknown' }
}

const matchAttachment = (
  attachments: TeamLiteratureAttachment[],
  fields: Extract<TeamLiteratureApiRequest, { action: 'uploadAttachment' }>['fields']
): boolean =>
  attachments.some(
    (attachment) =>
      attachment.sha256 === fields.sha256 &&
      attachment.kind === fields.attachment_kind &&
      attachment.filename === fields.filename &&
      attachment.title === (fields.title ?? '')
  )

export class TeamLiteratureService {
  private key = ''
  private connection = new AbortController()
  private disposed = false
  private readonly locks = new Map<string, Promise<unknown>>()

  constructor(private readonly deps: Dependencies) {}

  private changed(kind: Parameters<NonNullable<Dependencies['onChanged']>>[0]): void {
    try {
      this.deps.onChanged?.(kind)
    } catch {
      log.warn('Failed to notify listeners of a team library change')
    }
  }

  handleTeamViewChanged(): void {
    if (this.disposed) return
    const key = buildTeamConnectionKey(this.deps.teamAccountOwner.getView())
    if (key === this.key) return
    const initialized = !!this.key
    this.key = key
    this.connection.abort()
    this.connection = new AbortController()
    if (initialized) this.changed('connection')
  }

  getActiveTeamScopeKey(): string | null {
    return this.disposed ? null : activeScope(this.deps.teamAccountOwner.getView())
  }

  getActiveTeamStylesDir(): string | null {
    const scopeKey = this.getActiveTeamScopeKey()
    return scopeKey ? join(this.deps.getStorageRoot(), 'team-literature', scopeKey, 'styles') : null
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.connection.abort()
    await Promise.allSettled(this.locks.values())
  }

  async execute<Input extends TeamLiteratureRequest>(
    raw: Input,
    callerSignal?: AbortSignal
  ): Promise<TeamLiteratureResult<TeamLiteratureResponse[Input['action']]>>
  async execute(raw: unknown, callerSignal?: AbortSignal): Promise<TeamLiteratureResult>
  async execute(raw: unknown, callerSignal?: AbortSignal): Promise<TeamLiteratureResult> {
    const parsed = teamLiteratureRequestSchema.safeParse(raw)
    if (!parsed.success) return { ok: false, error: 'INVALID_REQUEST' }
    const request = parsed.data
    this.handleTeamViewChanged()
    const current = this.deps.teamAccountOwner.getView()
    const teamScopeKey = this.getActiveTeamScopeKey()
    if (!teamScopeKey || !current.orgId || !current.serverUrl)
      return { ok: false, error: 'unavailable' }
    if (request.connectionKey !== undefined && request.connectionKey !== this.key)
      return { ok: false, error: 'cancelled' }
    const connectionKey = this.key
    const run = {
      teamScopeKey,
      orgId: current.orgId,
      serverUrl: current.serverUrl,
      root: join(this.deps.getStorageRoot(), 'team-literature', teamScopeKey),
      signal: callerSignal
        ? AbortSignal.any([this.connection.signal, callerSignal])
        : this.connection.signal
    }
    const started = Date.now()
    try {
      run.signal.throwIfAborted()
      const data = await this.dispatch(request, run)
      this.handleTeamViewChanged()
      run.signal.throwIfAborted()
      return { ok: true, data }
    } catch (error) {
      this.handleTeamViewChanged()
      const failed = run.signal.aborted
        ? ({ ok: false, error: 'cancelled' } as const)
        : failure(error)
      log.warn('Team library operation failed', {
        orgId: run.orgId,
        kind: request.action,
        code: failed.error,
        durationMs: Date.now() - started
      })
      return failed
    } finally {
      if (connectionKey === this.key && !this.disposed && !readableActions.has(request.action))
        this.changed(request.action === 'syncTeamResources' ? 'resources' : 'library')
    }
  }

  // Serialize writes per scope and wait for cancelled work to finish after an account switch.
  private async locked<T>(run: Run, key: string, operation: () => Promise<T>): Promise<T> {
    const lockKey = run.teamScopeKey + ':' + key
    const previous = this.locks.get(lockKey)
    const pending = Promise.resolve(previous)
      .catch(() => undefined)
      .then(() => {
        run.signal.throwIfAborted()
        return operation()
      })
    this.locks.set(lockKey, pending)
    try {
      return await pending
    } finally {
      if (this.locks.get(lockKey) === pending) this.locks.delete(lockKey)
    }
  }

  private async api<Input extends TeamLiteratureApiRequest>(
    input: Input,
    run: Run
  ): Promise<TeamLiteratureWireResponse[Input['action']]> {
    run.signal.throwIfAborted()
    const result = await this.deps.teamAccountOwner.teamLiterature(input, run.signal)
    this.handleTeamViewChanged()
    run.signal.throwIfAborted()
    return result
  }

  private async dispatch(
    request: TeamLiteratureRequest,
    run: Run
  ): Promise<TeamLiteratureResponse[keyof TeamLiteratureResponse]> {
    switch (request.action) {
      case 'summary':
      case 'lookup':
      case 'createCollection':
      case 'patchCollection':
      case 'deleteCollection':
        return this.api(request, run)
      case 'list': {
        const page = await this.api(request, run)
        return { ...page, items: await this.enrich(page.items, run) }
      }
      case 'create': {
        const created = await this.api(request, run)
        const [item] = await this.enrich([created], run)
        return { ...item, reused: created.reused }
      }
      case 'get':
      case 'patch': {
        const [item] = await this.enrich([await this.api(request, run)], run)
        return item
      }
      case 'delete':
        return this.locked(run, 'items', async () => {
          const result = await this.api(request, run)
          if (request.permanent) {
            const db = await this.deps.getPrismaClient()
            run.signal.throwIfAborted()
            const links = await db.teamLiteratureLocalLink.findMany({
              where: { teamScopeKey: run.teamScopeKey, remoteItemId: request.itemId },
              select: { localItemId: true }
            })
            await db.teamLiteratureLocalLink.deleteMany({
              where: { teamScopeKey: run.teamScopeKey, remoteItemId: request.itemId }
            })
            for (const link of links) {
              await this.deps.overviews.replaceShared(
                link.localItemId,
                run.teamScopeKey,
                request.itemId,
                []
              )
            }
            await this.pruneUnreferencedBlobs(run)
          }
          return result
        })
      case 'shareFromLocal':
        return this.locked(run, 'items', () => this.share(request, run))
      case 'uploadAttachment':
        return this.locked(run, 'items', () => this.uploadFile(request, run))
      case 'deleteAttachment':
        return this.locked(run, 'items', async () => {
          const result = await this.api(
            { action: 'deleteAsset', kind: 'attachment', id: request.attachmentId },
            run
          )
          await this.pruneUnreferencedBlobs(run)
          return result
        })
      case 'ensureAttachmentCached': {
        const remote = await this.api({ action: 'get', itemId: request.itemId }, run)
        const attachment = remote.attachments.find(({ id }) => id === request.attachmentId)
        if (!attachment) throw new TeamLiteratureFailure('ASSET_NOT_FOUND')
        return this.ensureAttachment(attachment, run)
      }
      case 'materializeToLocal':
        return this.locked(run, 'items', () => this.materialize(request, run))
      case 'syncTeamResources':
        return this.locked(run, 'resources', () => this.syncResources(run))
      case 'importJournalDatasetToLocal':
        return this.locked(run, 'resources', () =>
          this.importLocalJournal(request.remoteDatasetId, run)
        )
      case 'importCitationStyleToLocal':
        return this.locked(run, 'resources', () =>
          this.importLocalStyle(request.remoteStyleId, run)
        )
      case 'publishJournalDataset':
        return this.locked(run, 'resources', () => this.publishJournal(request.datasetId, run))
      case 'publishCitationStyle':
        return this.locked(run, 'resources', () => this.publishStyle(request, run))
      case 'deleteJournalDataset':
      case 'deleteCitationStyle':
        return this.locked(run, 'resources', async () => {
          const journal = request.action === 'deleteJournalDataset'
          const result = await this.api(
            {
              action: 'deleteAsset',
              kind: journal ? 'journal' : 'style',
              id: journal ? request.remoteDatasetId : request.remoteStyleId
            },
            run
          )
          if (journal) {
            await this.deps.journalAttributes.removeTeamDatasets(
              run.teamScopeKey,
              [request.remoteDatasetId],
              run.signal
            )
            await this.pruneUnreferencedBlobs(run)
          }
          return result
        })
    }
  }

  private async enrich(
    items: TeamLiteratureItemDetail[],
    run: Run
  ): Promise<TeamLiteratureResponse['get'][]> {
    if (items.length === 0) return []
    const db = await this.deps.getPrismaClient()
    const links = await db.teamLiteratureLocalLink.findMany({
      where: {
        teamScopeKey: run.teamScopeKey,
        remoteItemId: { in: items.map(({ item }) => item.id) },
        localItem: { deletedAt: null, mergedIntoItemId: null }
      }
    })
    const byRemote = new Map(links.map((link) => [link.remoteItemId, link]))
    const cached = new Map<string, Promise<boolean>>()
    const results: TeamLiteratureResponse['get'][] = []
    for (const detail of items) {
      run.signal.throwIfAborted()
      const cachedAttachmentIds: string[] = []
      for (const attachment of detail.attachments) {
        const key = attachment.sha256 + ':' + attachment.size_bytes
        let check = cached.get(key)
        if (!check) {
          check = hasTeamFile(join(run.root, 'blobs', attachment.sha256), attachment.size_bytes)
          cached.set(key, check)
        }
        if (await check) cachedAttachmentIds.push(attachment.id)
      }
      const link = byRemote.get(detail.item.id)
      results.push({
        ...detail,
        ...(link && {
          localLink: {
            localItemId: link.localItemId,
            syncedMetadataRevision: link.syncedMetadataRevision,
            hasRemoteUpdate: detail.item.metadata_revision > link.syncedMetadataRevision
          }
        }),
        cachedAttachmentIds
      })
    }
    return results
  }

  private async link(
    db: Pick<Prisma.TransactionClient, 'teamLiteratureLocalLink'>,
    remote: TeamLiteratureItemDetail,
    localItemId: string,
    run: Run,
    syncedMetadataRevision = remote.item.metadata_revision
  ): Promise<void> {
    run.signal.throwIfAborted()
    const scope = { teamScopeKey: run.teamScopeKey, remoteItemId: remote.item.id }
    await db.teamLiteratureLocalLink.upsert({
      where: { teamScopeKey_remoteItemId: scope },
      create: { ...scope, localItemId, syncedMetadataRevision },
      update: { localItemId, syncedMetadataRevision, syncedAt: new Date() }
    })
    run.signal.throwIfAborted()
  }

  private async share(
    request: Request<'shareFromLocal'>,
    run: Run
  ): Promise<TeamLiteratureResponse['shareFromLocal']> {
    const items: TeamLiteratureResponse['shareFromLocal']['items'] = []
    const db = await this.deps.getPrismaClient()
    const { literatureCatalog, contentRepository } = this.deps
    for (const id of new Set(request.localItemIds)) {
      run.signal.throwIfAborted()
      const local = await literatureCatalog.get(id)
      if (!local) throw new TeamLiteratureFailure('local-item-unavailable')
      const localSources = await literatureCatalog.sources(local.id)
      const sources = toSharedLiteratureSources(
        localSources.filter(({ provider }) => provider !== 'team-literature')
      )
      // Check attachment availability, size and digest before creating the remote item to avoid orphaned records.
      const preparedAttachments: Array<{
        attachment: (typeof local.attachments)[number]
        version: (typeof local.attachments)[number]['versions'][number]
        contentBlobId: string
      }> = []
      if (request.includeAttachments) {
        for (const attachment of local.attachments) {
          const version = attachment.versions[0]
          if (!version) continue
          if (version.sizeBytes > TEAM_LITERATURE_FILE_LIMITS.attachment)
            throw new TeamLiteratureFailure('ASSET_TOO_LARGE')
          const row = await db.literatureAttachmentVersion.findUnique({
            where: { id: version.id },
            select: { contentBlobId: true }
          })
          if (!row) throw new TeamLiteratureFailure('local-file-unavailable')
          const lease = await contentRepository.openLease(row.contentBlobId).catch(() => {
            throw new TeamLiteratureFailure('local-file-unavailable')
          })
          try {
            if (
              lease.checksum !== version.checksum ||
              lease.size !== version.sizeBytes ||
              !lease.path
            )
              throw new TeamLiteratureFailure('local-file-unavailable')
          } finally {
            await lease.close()
          }
          preparedAttachments.push({ attachment, version, contentBlobId: row.contentBlobId })
        }
      }
      const remote = await this.api(
        {
          action: 'create',
          item: toSharedLiteratureItem(local.item, request.collectionIds),
          sources,
          // Give each share its own key so an earlier request cannot suppress a restore or a later update.
          clientRequestId: 'share-' + randomUUID(),
          duplicatePolicy: request.duplicatePolicy
        },
        run
      )
      if (remote.item.status !== 'active') throw new TeamLiteratureFailure('ITEM_NOT_FOUND')
      const publicationCheck = literaturePublicationCheckSnapshotSchema.safeParse(
        localSources.find(({ provider }) => provider === 'crossref-publication-check')?.rawMetadata
      )
      // Only share local or current-team bindings to keep other teams' journal names private.
      const binding = remote.journal_binding
        ? undefined
        : await db.journalItemBinding.findFirst({
            where: {
              itemId: local.id,
              journal: {
                entries: {
                  some: {
                    dataset: {
                      OR: [{ teamLink: null }, { teamLink: { teamScopeKey: run.teamScopeKey } }]
                    }
                  }
                }
              }
            },
            select: { journal: { select: { name: true, issnsJson: true, externalIdsJson: true } } }
          })
      const shareCheck =
        publicationCheck.success &&
        (!remote.publication_check || Object.keys(remote.publication_check).length === 0)
      if (shareCheck || binding) {
        const patched = await this.api(
          {
            action: 'patch',
            itemId: remote.item.id,
            publicationCheck: shareCheck
              ? sharedLiteratureObject(publicationCheck.data)
              : undefined,
            journalBinding: binding
              ? sharedLiteratureObject({
                  name: binding.journal.name,
                  issns: JSON.parse(binding.journal.issnsJson),
                  externalIds: JSON.parse(binding.journal.externalIdsJson)
                })
              : undefined
          },
          run
        )
        remote.item = patched.item
        remote.publication_check = patched.publication_check
        remote.journal_binding = patched.journal_binding
        remote.attachments = patched.attachments
      }
      for (const collectionId of new Set(request.collectionIds)) {
        if (!remote.item.collection_ids.includes(collectionId)) {
          await this.api(
            { action: 'patchCollection', collectionId, addItemIds: [remote.item.id] },
            run
          )
          remote.item.collection_ids.push(collectionId)
        }
      }

      let attachmentsUploaded = 0
      if (request.includeAttachments) {
        for (const { attachment, version, contentBlobId } of preparedAttachments) {
          const fields: Extract<
            TeamLiteratureApiRequest,
            { action: 'uploadAttachment' }
          >['fields'] = {
            item_id: remote.item.id,
            attachment_kind:
              attachment.kind === 'fullText'
                ? 'fullText'
                : attachment.kind === 'supplementary' || attachment.kind === 'supplement'
                  ? 'supplement'
                  : ('other' as const),
            filename: version.filename,
            title: attachment.title,
            content_type: version.contentType,
            sha256: version.checksum,
            page_count: version.pageCount
          }
          if (matchAttachment(remote.attachments, fields)) continue
          const lease = await contentRepository.openLease(contentBlobId).catch(() => {
            throw new TeamLiteratureFailure('local-file-unavailable')
          })
          try {
            if (
              lease.checksum !== version.checksum ||
              lease.size !== version.sizeBytes ||
              !lease.path
            )
              throw new TeamLiteratureFailure('local-file-unavailable')
            const uploaded = await this.upload(fields, lease.path, version.sizeBytes, run)
            remote.attachments.push(uploaded.attachment)
            attachmentsUploaded++
          } finally {
            await lease.close()
          }
        }
      }
      const bibliographicReconciled = !remote.reused || Boolean(remote.metadata_updated)
      await db.$transaction(async (tx) => {
        let syncedRevision = remote.item.metadata_revision
        if (!bibliographicReconciled) {
          const existingLink = await tx.teamLiteratureLocalLink.findUnique({
            where: {
              teamScopeKey_remoteItemId: {
                teamScopeKey: run.teamScopeKey,
                remoteItemId: remote.item.id
              }
            },
            select: { localItemId: true, syncedMetadataRevision: true }
          })
          // Reuse without a metadata update keeps the previous revision. Zero marks a new link as unsynced.
          syncedRevision =
            existingLink?.localItemId === local.id ? existingLink.syncedMetadataRevision : 0
        }
        await this.link(tx, remote, local.id, run, syncedRevision)
      })
      items.push({
        localItemId: local.id,
        remoteItemId: remote.item.id,
        reused: remote.reused,
        ...(remote.metadata_updated ? { metadataUpdated: true } : {}),
        attachmentsUploaded
      })
    }
    return { items }
  }

  private async resolveUploadPath(filePath: string): Promise<string> {
    try {
      return await this.deps.uploads.resolveManagedUploadPath(
        { path: filePath },
        { projectId: DEFAULT_UPLOAD_PROJECT_ID, sessionId: PENDING_UPLOAD_SESSION_ID }
      )
    } catch {
      throw new TeamLiteratureFailure('local-file-unavailable')
    }
  }

  private async uploadFile(
    request: Request<'uploadAttachment'>,
    run: Run
  ): Promise<TeamLiteratureResponse['uploadAttachment']> {
    const sourcePath = await this.resolveUploadPath(request.filePath)
    const { sha256, sizeBytes } = await inspectTeamFile(
      sourcePath,
      TEAM_LITERATURE_FILE_LIMITS.attachment,
      run.signal
    )
    const filename = basename(sourcePath)
    return this.upload(
      {
        item_id: request.itemId,
        attachment_kind: request.attachmentKind,
        title: request.title,
        filename,
        content_type: filename.toLowerCase().endsWith('.pdf') ? 'application/pdf' : undefined,
        sha256
      },
      sourcePath,
      sizeBytes,
      run
    )
  }

  private async upload(
    fields: Extract<TeamLiteratureApiRequest, { action: 'uploadAttachment' }>['fields'],
    path: string,
    sizeBytes: number,
    run: Run
  ): Promise<TeamLiteratureResponse['uploadAttachment']> {
    if (sizeBytes > TEAM_LITERATURE_FILE_LIMITS.attachment)
      throw new TeamLiteratureFailure('ASSET_TOO_LARGE')
    const request = { action: 'uploadAttachment' as const, fields }
    let result: TeamLiteratureResponse['uploadAttachment']
    try {
      result = await this.api(request, run)
    } catch (error) {
      if (!(
        error instanceof TeamApiError &&
        error.status === 409 &&
        error.reason === 'BLOB_NOT_FOUND'
      ))
        throw error
      result = await this.api({ ...request, file: { path } }, run)
    }
    if (result.attachment.sha256 !== fields.sha256 || result.attachment.size_bytes !== sizeBytes)
      throw new TeamLiteratureFailure('invalid-response')
    log.info('Team literature attachment upload completed', {
      orgId: run.orgId,
      itemId: fields.item_id,
      attachmentId: result.attachment.id,
      kind: fields.attachment_kind,
      sizeBytes,
      instant: result.instant
    })
    return result
  }

  private async ensureAttachment(
    attachment: TeamLiteratureAttachment,
    run: Run
  ): Promise<TeamLiteratureResponse['ensureAttachmentCached']> {
    if (attachment.size_bytes > TEAM_LITERATURE_FILE_LIMITS.attachment)
      throw new TeamLiteratureFailure('ASSET_TOO_LARGE')
    const filePath = await this.cacheBlob('attachment', attachment, run)
    return {
      filePath,
      filename: attachment.filename,
      contentType: attachment.content_type,
      sha256: attachment.sha256,
      sizeBytes: attachment.size_bytes
    }
  }

  private cacheBlob(
    kind: 'attachment' | 'journal',
    asset: { id: string; sha256: string; size_bytes: number },
    run: Run
  ): Promise<string> {
    const path = join(run.root, 'blobs', asset.sha256)
    return this.locked(run, 'blob:' + asset.sha256, async () => {
      if (!(await hasVerifiedTeamFile(path, asset, run.signal))) {
        const ticket = await this.api({ action: 'downloadBlob', kind, id: asset.id }, run)
        await cacheTeamBlob(path, ticket, asset, run.serverUrl, run.signal, this.deps.download)
      }
      return path
    })
  }

  // After deletion, keep cached blobs that are still referenced by other remote resources.
  private async pruneUnreferencedBlobs(run: Run): Promise<void> {
    const directory = join(run.root, 'blobs')
    const entries = await readdir(directory, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return []
        throw error
      }
    )
    const cachedHashes = entries
      .filter((entry) => entry.isFile() && /^[a-f0-9]{64}$/u.test(entry.name))
      .map((entry) => entry.name)
    if (cachedHashes.length === 0) return

    const referenced = new Set<string>()
    const maxPagesPerStatus = 50
    try {
      const summary = await this.api({ action: 'summary' }, run)
      for (const dataset of summary.journal_datasets) referenced.add(dataset.sha256)
      for (const status of ['active', 'deleted'] as const) {
        let seen = 0
        for (let pageNumber = 1; pageNumber <= maxPagesPerStatus; pageNumber++) {
          const result = await this.api(
            { action: 'list', query: { status, page: pageNumber, pageSize: 100 } },
            run
          )
          for (const detail of result.items) {
            for (const attachment of detail.attachments) referenced.add(attachment.sha256)
          }
          seen += result.items.length
          if (seen >= result.total) break
          if (result.items.length === 0 || pageNumber === maxPagesPerStatus) {
            // An incomplete listing cannot establish which cached blobs are safe to delete.
            return
          }
        }
      }
    } catch (error) {
      if (run.signal.aborted) return
      log.warn('Skipped team blob cache reconciliation after deletion', {
        orgId: run.orgId,
        error: error instanceof Error ? error.message : String(error)
      })
      return
    }

    for (const hash of cachedHashes) {
      if (referenced.has(hash) || run.signal.aborted) continue
      await this.locked(run, 'blob:' + hash, () =>
        rm(join(directory, hash), { force: true })
      ).catch(() => undefined)
    }
  }

  private async materialize(
    request: Request<'materializeToLocal'>,
    run: Run
  ): Promise<TeamLiteratureResponse['materializeToLocal']> {
    const { literatureCatalog, contentRepository } = this.deps
    const remote = await this.api({ action: 'get', itemId: request.itemId }, run)
    if (remote.item.status !== 'active') throw new TeamLiteratureFailure('ITEM_NOT_FOUND')
    const db = await this.deps.getPrismaClient()
    const stored = await db.teamLiteratureLocalLink.findUnique({
      where: {
        teamScopeKey_remoteItemId: { teamScopeKey: run.teamScopeKey, remoteItemId: request.itemId }
      }
    })
    const local = stored ? await literatureCatalog.get(stored.localItemId) : undefined
    const synced =
      !!local &&
      !!request.syncIfOutdated &&
      remote.item.metadata_revision > (stored?.syncedMetadataRevision ?? 0)
    const syncedMetadataRevision =
      local && !synced && stored ? stored.syncedMetadataRevision : remote.item.metadata_revision
    const sources = toLocalLiteratureSources(remote, run.teamScopeKey)
    let localItemId: string
    run.signal.throwIfAborted()
    if (!local) {
      const receipt = await literatureCatalog.importLinkedItem(
        toLocalLiteratureItem(remote),
        sources,
        (tx, id) => this.link(tx, remote, id, run)
      )
      localItemId = receipt.itemIds[0]
    } else {
      localItemId = local.id
      if (synced) {
        await literatureCatalog.applyMetadata(
          {
            itemId: local.id,
            expectedMetadataRevision: local.metadataRevision,
            item: toLocalLiteratureItem(remote, local.item),
            source: sources[sources.length - 1],
            sources
          },
          (tx) => this.link(tx, remote, local.id, run)
        )
      } else if (local.id !== stored?.localItemId) {
        await db.$transaction((tx) => this.link(tx, remote, local.id, run, syncedMetadataRevision))
      }
    }
    if (request.includeAttachments) {
      const present = new Set(
        (local?.attachments ?? []).flatMap((attachment) =>
          attachment.versions.map((version) =>
            JSON.stringify([attachment.kind, version.filename, version.checksum])
          )
        )
      )
      for (const attachment of remote.attachments) {
        const localKind = attachment.kind === 'supplement' ? 'supplementary' : attachment.kind
        const key = JSON.stringify([localKind, attachment.filename, attachment.sha256])
        const legacyKey = JSON.stringify([attachment.kind, attachment.filename, attachment.sha256])
        if (present.has(key) || present.has(legacyKey)) continue
        const file = await this.ensureAttachment(attachment, run)
        run.signal.throwIfAborted()
        await contentRepository.withPublishedContent(
          {
            sourcePath: file.filePath,
            contentType: file.contentType || 'application/octet-stream'
          },
          async (content) => {
            run.signal.throwIfAborted()
            if (content.checksum !== file.sha256 || content.sizeBytes !== BigInt(file.sizeBytes))
              throw new TeamLiteratureFailure('invalid-download')
            await literatureCatalog.attachContent(
              {
                itemId: localItemId,
                contentBlobId: content.id,
                kind: localKind,
                title: attachment.title,
                filename: file.filename,
                contentType: file.contentType || 'application/octet-stream',
                sizeBytes: file.sizeBytes,
                checksum: file.sha256,
                pageCount: attachment.page_count ?? undefined
              },
              async () => run.signal.throwIfAborted()
            )
          }
        )
        present.add(key)
      }
    }
    if (request.projectId && !local?.projectIds.includes(request.projectId)) {
      run.signal.throwIfAborted()
      await literatureCatalog.transact({
        kind: 'set-project-item',
        projectId: request.projectId,
        itemId: localItemId,
        included: true,
        source: 'team-literature'
      })
    }
    if (remote.has_overview || (remote.overviews && Object.keys(remote.overviews).length > 0)) {
      // Attachments and metadata can change the key used by the local overview panel.
      const saved = await literatureCatalog.get(localItemId)
      run.signal.throwIfAborted()
      if (!saved) throw new TeamLiteratureFailure('local-item-unavailable')
      const source = literatureOverviewSource(saved)
      if (source.active) {
        const overviews = toLocalLiteratureOverviews(remote, source)
        if (overviews.length > 0) {
          await this.deps.overviews.replaceShared(
            localItemId,
            run.teamScopeKey,
            remote.item.id,
            overviews
          )
        } else {
          // Keep the saved item and its cached overview if the remote overview format is incompatible.
          log.warn('Skipped incompatible shared literature overviews during materialize', {
            remoteItemId: remote.item.id,
            localItemId
          })
        }
      }
    } else if (remote.has_overview === false) {
      // Clear this source's cache only when the server explicitly reports no shared overview.
      await this.deps.overviews.replaceShared(localItemId, run.teamScopeKey, remote.item.id, [])
    }
    return { localItemId, created: !local, synced, syncedMetadataRevision }
  }

  private async syncResources(run: Run): Promise<TeamLiteratureResponse['syncTeamResources']> {
    const { journal_datasets: datasets, citation_styles: styles } = await this.api(
      { action: 'summary' },
      run
    )
    const db = await this.deps.getPrismaClient()
    const links = await db.teamJournalDatasetLink.findMany({
      where: { teamScopeKey: run.teamScopeKey }
    })
    const byRemote = new Map(links.map((link) => [link.remoteId, link]))
    let journalsSynced = 0
    let stylesSynced = 0
    let stylesRemoved = 0
    const failedJournalIds: string[] = []
    for (const dataset of datasets) {
      const existing = byRemote.get(dataset.id)
      if (existing?.remoteRevision === dataset.revision && existing.remoteSha256 === dataset.sha256)
        continue
      try {
        await this.syncJournal(dataset, run)
        journalsSynced++
      } catch (error) {
        if (run.signal.aborted) throw error
        failedJournalIds.push(dataset.id)
        // Skip a failed dataset so other journals and citation styles can still sync.
        log.warn('Skipped incompatible or unavailable team journal dataset during sync', {
          datasetId: dataset.id,
          source: dataset.source,
          year: dataset.year,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }
    const remoteIds = new Set(datasets.map(({ id }) => id))
    const journalsRemoved = await this.deps.journalAttributes.removeTeamDatasets(
      run.teamScopeKey,
      links.filter(({ remoteId }) => !remoteIds.has(remoteId)).map(({ remoteId }) => remoteId),
      run.signal
    )
    if (journalsRemoved > 0) await this.pruneUnreferencedBlobs(run)
    const directory = join(run.root, 'styles')
    const live = new Set(styles.map(({ sha256 }) => sha256 + '.csl'))
    for (const style of styles) {
      const { downloaded } = await this.cacheStyle(style, run)
      if (downloaded) stylesSynced++
    }
    const files = await readdir(directory, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return []
        throw error
      }
    )
    for (const file of files) {
      run.signal.throwIfAborted()
      if (file.isFile() && file.name.endsWith('.csl') && !live.has(file.name)) {
        await rm(join(directory, file.name), { force: true })
        stylesRemoved++
      }
    }
    return {
      journalsSynced,
      journalsRemoved,
      stylesSynced,
      stylesRemoved,
      ...(failedJournalIds.length > 0 ? { failedJournalIds } : {})
    }
  }

  private async cacheStyle(
    style: TeamLiteratureCitationStyle,
    run: Run
  ): Promise<{ path: string; downloaded: boolean }> {
    const path = join(run.root, 'styles', style.sha256 + '.csl')
    if (style.size_bytes > LITERATURE_CSL_MAX_BYTES)
      throw new TeamLiteratureFailure('ASSET_TOO_LARGE')
    if (await hasVerifiedTeamFile(path, style, run.signal)) return { path, downloaded: false }
    const download = await this.api({ action: 'downloadStyle', id: style.id }, run)
    if (
      download.id !== style.id ||
      download.sha256 !== style.sha256 ||
      download.size_bytes !== style.size_bytes
    )
      throw new TeamLiteratureFailure('invalid-download')
    await cacheTeamStyle(path, download.content, style, run.signal)
    return { path, downloaded: true }
  }

  private async loadJournalBundle(
    dataset: TeamLiteratureJournalDataset,
    run: Run
  ): Promise<JournalBundle> {
    if (dataset.size_bytes > TEAM_LITERATURE_FILE_LIMITS.journal)
      throw new TeamLiteratureFailure('ASSET_TOO_LARGE')
    const path = await this.cacheBlob('journal', dataset, run)
    const bytes = await readFile(path, { signal: run.signal })
    run.signal.throwIfAborted()
    const bundle = await decompress(bytes, { maxOutputLength: bundleMaxDecodedBytes })
      .then((data) =>
        journalBundleSchema.parse(
          JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data))
        )
      )
      .catch(() => {
        throw new TeamLiteratureFailure('INVALID_JOURNAL_BUNDLE')
      })
    if (
      bundle.dataset.source !== dataset.source ||
      bundle.dataset.year !== dataset.year ||
      bundle.rows.length !== dataset.entry_count
    )
      throw new TeamLiteratureFailure('INVALID_JOURNAL_BUNDLE')
    return bundle
  }

  private async syncJournal(dataset: TeamLiteratureJournalDataset, run: Run): Promise<void> {
    const bundle = await this.loadJournalBundle(dataset, run)
    run.signal.throwIfAborted()
    await this.deps.journalAttributes.importTeamDataset(
      bundle,
      {
        teamScopeKey: run.teamScopeKey,
        remoteId: dataset.id,
        remoteRevision: dataset.revision,
        remoteSha256: dataset.sha256,
        displaySource: dataset.source
      },
      run.signal
    )
  }

  private async importLocalJournal(
    remoteDatasetId: string,
    run: Run
  ): Promise<TeamLiteratureResponse['importJournalDatasetToLocal']> {
    const summary = await this.api({ action: 'summary' }, run)
    const remote = summary.journal_datasets.find(({ id }) => id === remoteDatasetId)
    if (!remote) throw new TeamLiteratureFailure('ASSET_NOT_FOUND')
    const journals = this.deps.journalAttributes
    const matchesLocal = ({ scope, source, year }: JournalDataset): boolean =>
      scope !== 'team' && source === remote.source && year === remote.year
    const existing = (await journals.run({ action: 'list' })).datasets?.find(matchesLocal)
    if (existing) return { datasetId: existing.id, created: false }
    const bundle = await this.loadJournalBundle(remote, run)
    const { datasets } = await importJournalBundle(
      (request) => journals.run(request),
      bundle,
      () => run.signal.aborted
    )
    const local = datasets?.find(matchesLocal)
    if (!local) throw new TeamLiteratureFailure('unknown')
    return { datasetId: local.id, created: true }
  }

  private async importLocalStyle(
    remoteStyleId: string,
    run: Run
  ): Promise<TeamLiteratureResponse['importCitationStyleToLocal']> {
    const summary = await this.api({ action: 'summary' }, run)
    const style = summary.citation_styles.find(({ id }) => id === remoteStyleId)
    if (!style) throw new TeamLiteratureFailure('ASSET_NOT_FOUND')
    const { path } = await this.cacheStyle(style, run)
    const content = await readFile(path, { encoding: 'utf8', signal: run.signal })
    const styleId = await this.deps.citationStyles.importTeamCopy(content, run.signal)
    return { styleId }
  }

  private async publishJournal(
    datasetId: string,
    run: Run
  ): Promise<TeamLiteratureResponse['publishJournalDataset']> {
    const journals = this.deps.journalAttributes
    const { datasets } = await journals.run({ action: 'list' })
    const dataset = datasets?.find(({ id, scope }) => id === datasetId && scope !== 'team')
    if (!dataset) throw new TeamLiteratureFailure('local-item-unavailable')
    const summary = await this.api({ action: 'summary' }, run)
    const current = summary.journal_datasets.find(
      ({ source, year }) => source === dataset.source && year === dataset.year
    )
    const bundle = await exportJournalBundle(
      (request) => journals.run(request),
      dataset,
      () => run.signal.aborted
    )
    const bytes = await compress(bundle)
    if (bytes.length > TEAM_LITERATURE_FILE_LIMITS.journal)
      throw new TeamLiteratureFailure('ASSET_TOO_LARGE')
    return this.api(
      {
        action: 'publishJournalDataset',
        file: { bytes },
        filename: 'journal-dataset.json.gz',
        expectedRevision: current?.revision ?? 0
      },
      run
    )
  }

  private async publishStyle(
    request: Request<'publishCitationStyle'>,
    run: Run
  ): Promise<TeamLiteratureResponse['publishCitationStyle']> {
    if (request.content !== undefined) {
      if (Buffer.byteLength(request.content) > LITERATURE_CSL_MAX_BYTES)
        throw new TeamLiteratureFailure('ASSET_TOO_LARGE')
      return this.api(
        { action: 'publishCitationStyle', content: request.content, replace: request.replace },
        run
      )
    }
    if (!request.filePath) throw new TeamLiteratureFailure('local-file-unavailable')
    const sourcePath = await this.resolveUploadPath(request.filePath)
    await inspectTeamFile(sourcePath, LITERATURE_CSL_MAX_BYTES, run.signal)
    return this.api(
      {
        action: 'publishCitationStyle',
        file: { path: sourcePath },
        filename: basename(sourcePath),
        replace: request.replace
      },
      run
    )
  }
}

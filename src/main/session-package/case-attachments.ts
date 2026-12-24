import { getPackageIntroduction } from '../../shared/package-attachment'
import type { AttachmentMember } from './attachment-archive-index'
import type { PackageAttachmentIndex } from '../../shared/package-attachment'
import { constants } from 'node:fs'
import { lstat, open, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'
import {
  parseCaseAttachmentPreviewPath,
  type CaseAttachmentApi,
  type CaseAttachmentIdentity,
  type CaseAttachmentOpenRequest,
  type CaseAttachmentProgress,
  type CaseAttachmentReadRequest
} from '../../shared/case-attachments'
import type { ArtifactPreviewResult } from '../../shared/artifacts'
import type { ApplicationCallerLease } from '../application-command-router'
import { readBoundedManagedFilePreviewLease } from '../managed-file-preview'
import {
  caseAttachmentPreviewMimeType,
  readExactRange,
  type ManagedPreviewTrustedLease
} from '../managed-preview-resources'
import { readPackageArchive } from './archive'
import { createPackageTemporaryDirectory } from './cleanup'
import { fileIdentity } from './materialize'
import type { TeamCaseService } from './team-cases'
import { downloadUseCase } from './use-case-download'

const IDLE_MS = 30 * 60_000
const CLOSED_ID_TTL_MS = 60_000
const MAX_CLOSED_IDS = 256
const MAX_ACTIVE_PREVIEWS = 4
const unavailable = (): Error => new Error('Case attachment preview is unavailable.')
const logger = createLogger('case-attachments')

type Authority = Pick<ApplicationCallerLease, 'signal' | 'isCurrent'>
type Result = Awaited<ReturnType<CaseAttachmentApi['open']>>
type FileEntry = {
  path: string
  sha256: string
  identity: string
  mimeType?: string
}
type Run = {
  controller: AbortController
  check: () => void
  progress: CaseAttachmentProgress | null
  noteId?: string
  directory: Map<string, FileEntry>
  files: Map<string, FileEntry>
  ready: boolean
  drained: PromiseWithResolvers<void>
  readers: number
  idle?: ReturnType<typeof setTimeout>
}

export class CaseAttachmentPreviews {
  private readonly runs = new Map<string, Run>()
  private readonly pending = new Set<Promise<void>>()
  private readonly closed = new Map<string, number>()
  private disposed = false

  constructor(
    private readonly options: {
      team?: Pick<TeamCaseService, 'previewConnection' | 'downloadPreview'>
      downloadOfficial?: typeof downloadUseCase
      tempRoot?: string
      prepareTempRoot?: () => Promise<void>
    } = {}
  ) {}

  async open(
    ownerId: number,
    caller: Authority,
    request: CaseAttachmentOpenRequest
  ): Promise<Result> {
    const key = this.key(ownerId, request)
    if (
      this.disposed ||
      !caller.isCurrent() ||
      caller.signal.aborted ||
      this.runs.has(key) ||
      (this.closed.get(key) ?? 0) > Date.now() ||
      this.pending.size >= MAX_ACTIVE_PREVIEWS
    )
      throw unavailable()
    const team = request.source.kind === 'team' ? this.options.team : undefined
    if (request.source.kind === 'team' && !team) throw unavailable()
    const connection = team?.previewConnection()
    const controller = new AbortController()
    const invalidate = (): void => controller.abort(unavailable())
    const check = (): void => {
      if (!caller.isCurrent() || (connection && !connection.isCurrent())) invalidate()
      controller.signal.throwIfAborted()
    }
    check()
    const run: Run = {
      controller,
      check,
      progress: null,
      directory: new Map(),
      files: new Map(),
      drained: Promise.withResolvers<void>(),
      readers: 0,
      ready: false
    }
    this.runs.set(key, run)
    const remove = (): void => {
      this.runs.delete(key)
      clearTimeout(run.idle)
      caller.signal.removeEventListener('abort', invalidate)
      connection?.signal.removeEventListener('abort', invalidate)
      if (!run.readers) run.drained.resolve()
    }
    controller.signal.addEventListener('abort', remove, { once: true })
    caller.signal.addEventListener('abort', invalidate, { once: true })
    connection?.signal.addEventListener('abort', invalidate, { once: true })

    let releaseStage: (() => Promise<void>) | undefined
    const load = async (): Promise<Result> => {
      const progress = (completedBytes: number, totalBytes: number): void => {
        if (!controller.signal.aborted) run.progress = { completedBytes, totalBytes }
      }
      await this.options.prepareTempRoot?.()
      check()
      const source = request.source
      const downloaded =
        source.kind === 'official'
          ? await (this.options.downloadOfficial ?? downloadUseCase)(
              source.slug,
              controller.signal,
              progress,
              this.options.tempRoot
            )
          : await team!.downloadPreview(source.caseId, controller.signal, progress)
      try {
        check()
        const { directory, release } = await createPackageTemporaryDirectory(
          this.options.tempRoot ?? tmpdir(),
          'open-science-case-preview-'
        )
        releaseStage = release
        const extracted = join(directory, 'archive')
        let validated: { index: PackageAttachmentIndex; members: AttachmentMember[] } | undefined
        await readPackageArchive(
          downloaded.path,
          extracted,
          controller.signal,
          undefined,
          undefined,
          (result) => {
            validated = result
          }
        )
        check()
        if (!validated) return { index: null }
        const { index, members } = validated
        // Filtering an inactive legacy introduction can leave no visible entries.
        if (!index.files.length && !index.resourceReferences?.length) return { index: null }
        const attachments = join(directory, 'attachment')
        await rename(join(extracted, 'attachment'), attachments)
        await rm(extracted, { recursive: true, force: true })
        run.noteId = getPackageIntroduction(index)?.id
        for (const file of members) {
          check()
          const path = join(attachments, file.archive)
          const stat = await lstat(path, { bigint: true })
          if (!stat.isFile() || stat.size !== BigInt(file.size)) throw unavailable()
          const record = {
            path,
            sha256: file.sha256,
            identity: fileIdentity(stat),
            mimeType: caseAttachmentPreviewMimeType(file.mimeType)
          }
          if (file.id) run.files.set(file.id, record)
          else if (file.archive.startsWith('introduction/')) run.directory.set(file.archive, record)
        }
        return {
          index,
          ...(members.some(({ archive }) => archive.startsWith('introduction/')) && {
            hasIntroductionDirectory: true
          })
        }
      } finally {
        await downloaded.release()
      }
    }
    const loaded = load()
    const finished = loaded.then(
      () => undefined,
      () => undefined
    )
    const cleanup = Promise.all([finished, run.drained.promise])
      .then(() => releaseStage?.())
      .catch((error) =>
        logger.warn('failed to clean up case preview', diagnosticErrorFields(error))
      )
      .finally(() => this.pending.delete(cleanup))
    this.pending.add(cleanup)
    try {
      const result = await loaded
      check()
      if (!result.index) {
        invalidate()
        await cleanup
      } else {
        run.ready = true
        this.touch(run)
      }
      return result
    } catch (error) {
      invalidate()
      await cleanup
      throw error
    }
  }

  async read(ownerId: number, request: CaseAttachmentReadRequest): Promise<ArtifactPreviewResult> {
    const lease = await this.openFileForRequest(ownerId, request, true)
    try {
      return await readBoundedManagedFilePreviewLease(
        lease,
        { ...request, path: lease.path },
        'Invalid case attachment encoding.'
      )
    } finally {
      await lease.close()
    }
  }

  async close(ownerId: number, request: CaseAttachmentIdentity): Promise<void> {
    const key = this.key(ownerId, request)
    // Local Web requests can reach the host out of order.
    this.closed.delete(key)
    this.closed.set(key, Date.now() + CLOSED_ID_TTL_MS)
    if (this.closed.size > MAX_CLOSED_IDS) this.closed.delete(this.closed.keys().next().value!)
    this.runs.get(key)?.controller.abort(unavailable())
  }

  progress(ownerId: number, request: CaseAttachmentIdentity): CaseAttachmentProgress | null {
    const run = this.runs.get(this.key(ownerId, request))
    try {
      run?.check()
      return run?.progress ?? null
    } catch {
      return null
    }
  }

  openFile(ownerId: number, path: string): Promise<ManagedPreviewTrustedLease> {
    return this.openFileForRequest(ownerId, parseCaseAttachmentPreviewPath(path))
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const run of this.runs.values()) run.controller.abort(unavailable())
    this.closed.clear()
    await Promise.all(this.pending)
  }

  private key(ownerId: number, request: CaseAttachmentIdentity): string {
    return `${ownerId}/${request.requestId}`
  }

  private touch(run: Run): void {
    clearTimeout(run.idle)
    run.idle = setTimeout(() => run.controller.abort(unavailable()), IDLE_MS).unref()
  }

  private async openFileForRequest(
    ownerId: number,
    request: Pick<
      CaseAttachmentReadRequest,
      'requestId' | 'attachmentId' | 'expectedSha256' | 'relativePath'
    >,
    allowAsset = false
  ): Promise<ManagedPreviewTrustedLease> {
    const run = this.runs.get(this.key(ownerId, request))
    const entry = run?.files.get(request.attachmentId)
    if (!run?.ready || !entry || entry.sha256 !== request.expectedSha256) throw unavailable()
    const file =
      request.relativePath === undefined
        ? entry
        : allowAsset && request.attachmentId === run.noteId
          ? run.directory.get('introduction/' + request.relativePath)
          : undefined
    if (!file) throw unavailable()
    run.check()
    this.touch(run)
    run.readers += 1
    let handle: Awaited<ReturnType<typeof open>> | undefined
    let closed = false
    const close = async (): Promise<void> => {
      if (closed) return
      closed = true
      try {
        await handle?.close()
      } finally {
        run.readers -= 1
        if (run.controller.signal.aborted && !run.readers) run.drained.resolve()
      }
    }
    try {
      const input = await open(
        file.path,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
      )
      handle = input
      const snapshot = await input.stat({ bigint: true })
      const verifyUnchanged = async (): Promise<void> => {
        const current = await input.stat({ bigint: true })
        run.check()
        if (!current.isFile() || fileIdentity(current) !== file.identity) throw unavailable()
      }
      if (!snapshot.isFile() || fileIdentity(snapshot) !== file.identity) throw unavailable()
      run.check()
      const read: ManagedPreviewTrustedLease['read'] = async (buffer, offset, length, position) => {
        run.check()
        this.touch(run)
        const { bytesRead } = await input.read(buffer, offset, length, position)
        await verifyUnchanged()
        return { bytesRead }
      }
      return {
        path: file.path,
        size: Number(snapshot.size),
        snapshot,
        versionToken: Number(snapshot.mtimeNs / 1_000_000n),
        checksum: file.sha256,
        mimeType: file.mimeType,
        signal: run.controller.signal,
        read,
        readRange: async (begin, end) => {
          const buffer = Buffer.alloc(end - begin)
          await readExactRange({ read }, buffer, begin)
          await verifyUnchanged()
          return buffer
        },
        verifyUnchanged,
        close
      }
    } catch (error) {
      await close()
      throw error
    }
  }
}

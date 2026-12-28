import { findPackageAttachmentDuplicate } from './package-attachment-duplicates'
import {
  pendingPackageAttachment,
  beginPackageAttachmentTransfers,
  discardPackageAttachmentTransfers
} from '../uploads/package-attachment-pending'
import {
  ArchiveAvailabilityError,
  SessionExportBlockedError,
  sessionExportBlockerMessage
} from '../archive/availability-error'
import { readBoundedManagedFilePreview } from '../managed-file-preview'
import type { PreparedAttachmentExport } from './package-attachment-store'
import { legacySpecialistResources } from './package-resources'
import {
  PACKAGE_NOTE_FILENAME,
  PACKAGE_NOTE_PAGE_BYTES,
  getPackageIntroduction,
  getPackageIntroductionFormat,
  packageAttachmentDraftFromIndex,
  packageAttachmentKey,
  safePackageAttachmentName,
  type PackageAttachmentDraft,
  type PackageNotePage
} from '../../shared/package-attachment'
import { downloadUseCase, UseCaseDownloadError } from './use-case-download'
import { resolveSessionPackageWebPolicy } from './web-evidence'
import type { UseCaseSource } from '../../shared/use-cases'
import { desktopShellInteraction, desktopFileInteraction } from '../desktop-interaction'
import { ApplicationCommandError } from '../../shared/application-command-contract'
import {
  isInvalidPackageArchive,
  PACKAGE_DOT_SLASH_MEMBER,
  PACKAGE_REQUIRES_UPDATE
} from './archive'
import { PACKAGE_RO_CRATE_MISMATCH } from './ro-crate'
import {
  PackageSensitiveContentError,
  type PackageSensitiveContentSource
} from './sensitive-content'
import { ForkPendingApprovalError, ForkRecoveryRequiredError } from './fork-session'
import { NotebookExecutionAdmissionError } from '../notebook/execution-admission'
import { redactSensitiveText } from '@aipoch/diagnostics'
import { formatPackageBytes, packageImportPercent } from '../../shared/session-package'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, opendir, readdir, realpath, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import type {
  AgentPackageOperationReference,
  PackageFileDigest,
  SensitiveContentEvidence,
  SensitiveExportDecision,
  SessionPackageExportResult,
  SessionPackageImportResult,
  SessionPackageRequest,
  SessionPackageSummary
} from '../../shared/session-package'
import { sanitizeExportFilename } from '../../shared/conversation-export'
import type { NativeTranslator } from '../locale/main-process-messages'
import { publishUserFile } from '../user-file-publisher'
import { PACKAGE_MAX_BYTES } from '../../shared/session-package'
import {
  PackageImportRecoveryRequiredError,
  type SessionPackageImportRecovery,
  type SessionPackageService
} from './service'
import { createLogger, diagnosticErrorFields } from '@aipoch/diagnostics/node'
import { copyFileWithinBudget, digestFileWithinBudget } from '../bounded-file-io'
import { PackageExportBlockedError, SessionPackageOperation } from './operation'
import { readExportReceipt, saveExportReceipt } from './export-receipt'
import { readImportReceipt, saveImportReceipt } from './import-receipt'
import type { DataRootWriteOptions } from '../storage/migration-state'
import {
  createOwnedTemporaryDirectory,
  PackageCleanupPendingError,
  withPackageCleanup
} from './cleanup'
import { assertPackageCapacity, PackageCapacityError } from './capacity'
import { withPackageTransfer } from './transfer'
import type {
  TeamCaseDetail,
  TeamCaseErrorCode,
  TeamCaseUploadMetadata
} from '../../shared/team-cases'
import type { UploadTeamCaseInput } from '../settings/team-api'
import { TeamCaseFailure } from './team-cases'
import type {
  PackageOperationSnapshot,
  PackageOperationRequest
} from '../../shared/session-package'

type TeamCaseUploader = (input: UploadTeamCaseInput, signal: AbortSignal) => Promise<TeamCaseDetail>

const formatExportArchiveFilename = (title: string): string => {
  const today = new Date()
  const date = [
    today.getFullYear(),
    String(today.getMonth() + 1).padStart(2, '0'),
    String(today.getDate()).padStart(2, '0')
  ].join('-')
  return `${sanitizeExportFilename(title || 'Session', 220)}-${date}.science`
}

const translateTeamCaseUploadError = (
  errorCode: TeamCaseErrorCode,
  translate: NativeTranslator
): string => {
  switch (errorCode) {
    case 'unconfigured':
    case 'signed-out':
      return translate('Sign in to team in Settings before uploading team cases.')
    case 'expired':
      return translate('Your team session expired. Sign in again in team Settings and try again.')
    case 'storage-not-configured':
      return translate(
        'Object storage for team case sharing is not configured on this team server.'
      )
    case 'storage-unavailable':
      return translate('The team case storage service could not be reached. Try again shortly.')
    case 'license-inactive':
      return translate('Your team does not have an active license for uploading cases.')
    case 'seat-required':
      return translate('An assigned team seat is required before you can upload team cases.')
    case 'org-inactive':
      return translate(
        'Your team is currently inactive. Contact your administrator before uploading.'
      )
    case 'account-disabled':
      return translate(
        'Your team account is disabled. Contact your team administrator before uploading.'
      )
    case 'no-organization':
      return translate('Join a team before uploading shared cases.')
    case 'forbidden':
      return translate('Your role does not have permission to upload team cases.')
    case 'rate-limited':
      return translate('The team upload queue is busy. Wait a moment and try again.')
    case 'upload-in-progress':
      return translate(
        'This upload is still being processed by team. Wait a moment and check the team case list before retrying.'
      )
    case 'package-too-large':
      return translate(
        'The Session package exceeds the maximum upload size allowed by your team server.'
      )
    case 'unsupported-package':
      return translate(
        'This team server rejected the package format as unsupported. Update your team server or check the package contents.'
      )
    case 'package-invalid':
      return translate(
        'team rejected the package or case details. Check the case name and package contents, then try again.'
      )
    case 'upload-timeout':
    case 'timeout':
      return translate(
        'Uploading the Session package to team timed out. Check your connection and try again.'
      )
    case 'network':
      return translate(
        'Could not connect to team. Check your network connection and team server address in Settings, then try again.'
      )
    case 'invalid-response':
      return translate('team returned an unexpected response while uploading the team case.')
    case 'cancelled':
      return translate(
        'The upload was cancelled because your team session changed. Sign in and try again.'
      )
    default:
      return translate(
        'Could not upload the Session package to team. Check your connection and try again.'
      )
  }
}

type NativeImportFile = {
  id: string
  path: string
  filename: string
  target?: import('../../shared/session-package').SessionPackageImportRequest
  originClientId?: string
  onReleased?: () => void | Promise<void>
  validateBeforeTarget?: boolean
  work?: Promise<void>
  recovery?: PackageImportRecoveryRequiredError
}
class PackageSourceUnavailableError extends Error {}
class SensitiveExportCandidateChangedError extends Error {}
const sensitiveReviewTimeoutMs = 10 * 60_000

// Exact application-owned messages only: parser and filesystem errors can contain research data.
const safeFailureMessages = new Set([
  'Required Web execution evidence cannot be shared under the current data policy.',
  'Legacy file references must have immutable Versions before packaging.',
  'Session or Notebook references missing file evidence.',
  'Session package exceeds the file count limit.',
  'Session package contains too many files.',
  'Execution file evidence exceeds the package limit.'
])

// Native pickers and the preload File bridge supply filesystem paths. A private archive freezes
// the bytes reviewed in the confirmation before import or external save.
export class SessionPackageDesktop {
  readonly operations: SessionPackageOperation
  private introductionUploads?: { operationId: string; md: string[]; html: string[] }
  private pendingFiles: NativeImportFile[] = []
  private activeFile?: NativeImportFile
  private sensitiveReview?: {
    operationId: string
    signal: AbortSignal
    resolve: (confirmed: boolean) => void
    confirming: boolean
  }
  private teamCaseUploader?: TeamCaseUploader
  private downloadDirectory?: string
  private lastImportFile?: NativeImportFile
  private pendingUseCase?: {
    requestId: string
    source: UseCaseSource
    target: NonNullable<NativeImportFile['target']>
    callerId?: string
    originClientId?: string
  }
  private enqueueing: Promise<void> = Promise.resolve()
  private busy = false
  private readonly pendingCleanup = new Set<() => Promise<void>>()
  private readonly shutdown = new AbortController()
  private operation: Promise<unknown> = Promise.resolve()
  constructor(
    private readonly options: {
      service: SessionPackageService
      exportReceiptProfile?: string
      translate: NativeTranslator
      withDataRootWrite: <T>(
        work: () => Promise<T>,
        scope?: { owner?: 'session-package-cleanup'; operationId?: string },
        options?: DataRootWriteOptions
      ) => Promise<T>
      withPackageCleanupWrite?: <T>(
        operationId: string,
        work: () => Promise<T>,
        options?: DataRootWriteOptions
      ) => Promise<T>
      afterImport: (
        identity: SessionPackageRequest,
        originClientId: string | undefined,
        projectCreated: boolean
      ) => Promise<void>
      reserveExport?: (identity: SessionPackageRequest, signal: AbortSignal) => Promise<() => void>
      reserveImport?: (projectId: string, signal: AbortSignal) => Promise<() => void>
      onAttachmentsCommitted?: (projectId: string, kind?: 'upsert' | 'delete') => void
      onOperationChanged?: (snapshot: PackageOperationSnapshot) => void
      onSensitiveContentFailure?: (
        request: SessionPackageRequest,
        evidence: SensitiveContentEvidence[],
        sources: PackageSensitiveContentSource[]
      ) => void
      cancelBrowserTransfer?: (id: string) => Promise<void>
      assertCanStart?: () => void
      uploadTeamCase?: TeamCaseUploader
    }
  ) {
    this.operations = new SessionPackageOperation(
      (snapshot) => {
        options.onOperationChanged?.(snapshot)
        // Defer until run() has completed ownership release and any active file has settled.
        if (!this.operations.active) queueMicrotask(() => this.pumpOpenFiles())
      },
      (snapshot) => this.persistImportReceipt(snapshot)
    )
  }

  private async persistImportReceipt(snapshot: PackageOperationSnapshot): Promise<void> {
    if (!this.options.exportReceiptProfile) return
    try {
      await saveImportReceipt(this.options.exportReceiptProfile, snapshot)
    } catch (error) {
      createLogger('session-package').warn('Could not save import receipt', {
        operationId: snapshot.id,
        ...diagnosticErrorFields(error)
      })
    }
  }

  private async persistImportTarget(identity: SessionPackageRequest): Promise<void> {
    const snapshot = this.operations.snapshot
    const profile = this.options.exportReceiptProfile
    if (!snapshot || !profile) return
    await saveImportReceipt(profile, {
      ...snapshot,
      result: { recovery: { ...identity, operationId: snapshot.id, outcome: 'unconfirmed' } }
    })
  }

  private async lookupStoredPackageOperation(
    request: Extract<PackageOperationRequest, { action: 'lookup-agent-operation' }>
  ): Promise<PackageOperationSnapshot | null> {
    const profile = this.options.exportReceiptProfile
    if (profile) {
      const receipt = await readImportReceipt(profile, request)
      if (receipt) return receipt
      const exported = await readExportReceipt(profile, request)
      if (exported) return exported
    }
    if (!request.operationId || request.correlationId) return null
    const recovery = await this.options.service.inspectImportRecovery(request.operationId)
    return this.recoverySnapshot(recovery, undefined, true)
  }

  registerTeamCaseUploader(uploader: TeamCaseUploader): () => void {
    this.teamCaseUploader = uploader
    return () => {
      if (this.teamCaseUploader === uploader) this.teamCaseUploader = undefined
    }
  }

  private resolveTeamCaseUploader(): TeamCaseUploader | undefined {
    return this.teamCaseUploader ?? this.options.uploadTeamCase
  }

  reportOpenOverflow(): void {
    this.operations.setPendingImports(
      this.pendingFiles.map(({ id, filename }) => ({ id, filename })),
      true
    )
  }

  enqueueFile(
    path: string,
    onReleased?: () => void,
    validateBeforeTarget = false
  ): Promise<boolean> {
    const releaseSource = onReleased
    let released = false
    onReleased = releaseSource
      ? () => {
          if (released) return
          released = true
          releaseSource()
        }
      : undefined
    const enqueue = this.enqueueing
      .then(async () => {
        if (this.shutdown.signal.aborted) {
          onReleased?.()
          return false
        }
        const canonical = await realpath(path).catch(() => path)
        if (this.shutdown.signal.aborted) {
          onReleased?.()
          return false
        }
        if (
          this.activeFile?.path === canonical ||
          this.pendingFiles.some((file) => file.path === canonical)
        ) {
          this.operations.setPendingImports(
            this.pendingFiles.map(({ id, filename }) => ({ id, filename }))
          )
          this.operations.present()
          return true
        }
        if (this.pendingFiles.length >= 16) {
          onReleased?.()
          this.operations.setPendingImports(
            this.pendingFiles.map(({ id, filename }) => ({ id, filename })),
            true
          )
          return false
        }
        const startImmediately = this.pendingFiles.length === 0 && !this.operations.active
        this.pendingFiles.push({
          id: randomUUID(),
          path: canonical,
          filename: basename(path),
          onReleased,
          validateBeforeTarget
        })
        this.operations.setPendingImports(
          this.pendingFiles.map(({ id, filename }) => ({ id, filename }))
        )
        this.pumpOpenFiles(startImmediately)
        this.operations.present()
        return true
      })
      .catch((error) => {
        onReleased?.()
        createLogger('session-package').warn(
          'Could not receive package file',
          diagnosticErrorFields(error)
        )
        return false
      })
    this.enqueueing = enqueue.then(() => undefined)
    return enqueue
  }

  private pumpOpenFiles(force = false): void {
    if (
      this.shutdown.signal.aborted ||
      this.activeFile ||
      this.operations.active ||
      !this.pendingFiles.length ||
      this.operations.snapshot?.cleanupPending ||
      (!force && ['failed', 'succeeded'].includes(this.operations.snapshot?.state ?? ''))
    )
      return
    const file = this.pendingFiles.shift()!
    this.activeFile = file
    this.operations.setPendingImports(
      this.pendingFiles.map(({ id, filename }) => ({ id, filename }))
    )
    file.work = this.import(undefined, file.originClientId, file.target ?? {}, file.path, {
      validateBeforeTarget: file.validateBeforeTarget
    })
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        this.activeFile = undefined
        this.pumpOpenFiles()
      })
  }

  async cancelReceivedFile(path: string): Promise<void> {
    await this.enqueueing
    path = await realpath(path).catch(() => path)
    // Only this source is cancelled. Other pending imports and an unrelated active operation survive.
    const pending = this.pendingFiles.filter((file) => file.path === path)
    this.pendingFiles = this.pendingFiles.filter((file) => file.path !== path)
    for (const file of pending) await file.onReleased?.()
    this.operations.setPendingImports(
      this.pendingFiles.map(({ id, filename }) => ({ id, filename }))
    )
    const active = this.activeFile
    if (active?.path === path) {
      this.operations.cancel()
      await active.work
      await active.onReleased?.()
    }
    const last = this.lastImportFile
    if (last?.path === path) {
      await last.onReleased?.()
      if (this.lastImportFile === last) this.lastImportFile = undefined
    }
  }

  respond(
    request: PackageOperationRequest,
    desktopCallerId?: string
  ): PackageOperationSnapshot | null | Promise<PackageOperationSnapshot | null> {
    if (request.action === 'lookup-agent-operation') {
      const current = this.operations.snapshot
      if (
        current?.agent &&
        (!request.operationId || current.id === request.operationId) &&
        (!request.correlationId || current.agent.correlationId === request.correlationId)
      )
        return current
      return this.lookupStoredPackageOperation(request)
    }
    if (request.action === 'agent-fork') {
      const { session, correlationId } = request
      const current = this.operations.snapshot
      if (
        this.operations.active ||
        this.lastImportFile?.recovery ||
        current?.result?.recovery ||
        current?.agent?.correlationId === correlationId
      )
        throw new ApplicationCommandError(
          'session-package-operation-conflict',
          'Resolve the current package operation before forking.'
        )
      void this.fork(session, undefined, { correlationId }).catch(() => undefined)
      return this.operations.snapshot
    }
    if (request.action === 'agent-import') {
      const { sourcePath, target, correlationId } = request
      if (!isAbsolute(sourcePath) || sourcePath.includes('\0'))
        throw new ApplicationCommandError(
          'invalid-command-arguments',
          'Use an absolute package path.'
        )
      const current = this.operations.snapshot
      if (
        this.operations.active ||
        this.lastImportFile?.recovery ||
        current?.result?.recovery ||
        current?.agent?.correlationId === correlationId
      )
        throw new ApplicationCommandError(
          'session-package-operation-conflict',
          'Resolve the current package operation before importing.'
        )
      void this.import(undefined, undefined, target, sourcePath, {
        nonInteractive: true,
        agent: { correlationId, sourcePath }
      }).catch(() => undefined)
      return this.operations.snapshot
    }
    if (request.action === 'agent-export') {
      const { session, destinationPath, correlationId } = request
      if (!isAbsolute(destinationPath))
        throw new ApplicationCommandError(
          'invalid-command-arguments',
          'Use an absolute export path.'
        )
      const current = this.operations.snapshot
      if (
        this.operations.active ||
        current?.result?.recovery ||
        current?.agent?.correlationId === correlationId
      )
        throw new ApplicationCommandError(
          'session-package-operation-conflict',
          'Another package operation must be resolved before starting this export.'
        )
      const agent = { correlationId, destinationPath }
      // run() admits the operation synchronously. Completion remains owned by the same
      // package operation even after this HTTP request has returned or disconnected.
      void this.exportWithPolicy(session, undefined, destinationPath, false, agent).catch(
        () => undefined
      )
      return this.operations.snapshot
    }
    if (request.action === 'cancel-browser-transfer') {
      return Promise.resolve(this.options.cancelBrowserTransfer?.(request.transferId)).then(
        () => this.operations.snapshot
      )
    }
    if (request.action === 'respond-export-review') return this.respondToExportReview(request)
    if (request.action === 'export-with-sensitive-content') {
      if (!desktopCallerId)
        throw new ApplicationCommandError(
          'command-unavailable',
          'Review and confirm this export in Open-Science Desktop.'
        )
      const snapshot = this.operations.snapshot
      const pending = this.sensitiveReview
      if (
        !snapshot?.sensitiveExportReview ||
        pending?.operationId !== request.operationId ||
        snapshot.id !== request.operationId ||
        pending.signal.aborted ||
        pending.confirming ||
        Date.now() >= snapshot.sensitiveExportReview.expiresAt
      )
        throw new Error('No pending sensitive export is available.')
      const { translate } = this.options
      const { destination, fileDigest } = snapshot.sensitiveExportReview
      // Keep the path and fingerprint visibly distinct from the warning, including when an
      // automation caller supplied an unusual filename containing control characters.
      const detail = [
        destination?.replace(/[\p{Cc}\p{Cf}]/gu, '\uFFFD').slice(0, 32000),
        `${formatPackageBytes(fileDigest.sizeBytes)} · SHA-256: ${fileDigest.checksum}`
      ]
        .filter(Boolean)
        .join('\n\n')
      const native = desktopFileInteraction()
      pending.confirming = true
      return native
        .confirm(
          {
            type: 'warning',
            message: translate(
              'This package may contain credentials or private information. Exporting anyway includes flagged content without redaction. Review the package before sharing.'
            ),
            detail,
            buttons: [translate('Cancel'), translate('Export anyway')],
            defaultId: 0,
            cancelId: 0
          },
          desktopCallerId,
          pending.signal
        )
        .then(({ response }) => {
          pending.signal.throwIfAborted()
          if (Date.now() >= snapshot.sensitiveExportReview!.expiresAt)
            throw new Error('The sensitive export review expired.')
          this.resolveSensitiveReview(pending, {
            source: 'desktop',
            decision: response === 1 ? 'approved' : 'rejected'
          })
          return this.operations.snapshot
        })
        .catch((error: unknown) => {
          pending.confirming = false
          throw error
        })
    }
    if (
      request.action === 'dismiss-queue-warning' ||
      request.action === 'discard-import' ||
      request.action === 'next-import' ||
      request.action === 'retry-import'
    ) {
      if (request.operationId !== this.operations.snapshot?.id)
        throw new Error('The package operation is no longer active.')
      if (request.action === 'dismiss-queue-warning') {
        this.operations.setPendingImports(
          this.pendingFiles.map(({ id, filename }) => ({ id, filename })),
          false
        )
      } else if (request.action === 'discard-import') {
        if (this.lastImportFile?.id === request.requestId) {
          if (
            this.operations.active ||
            this.activeFile ||
            this.lastImportFile.recovery ||
            this.operations.snapshot?.cleanupPending
          )
            throw new Error('Wait for the current package operation to finish.')
          const source = this.lastImportFile
          return Promise.resolve(source.onReleased?.()).then(() => {
            if (this.lastImportFile === source) this.lastImportFile = undefined
            return this.operations.snapshot
          })
        }
        this.pendingFiles.find((file) => file.id === request.requestId)?.onReleased?.()
        this.pendingFiles = this.pendingFiles.filter((file) => file.id !== request.requestId)
        this.operations.setPendingImports(
          this.pendingFiles.map(({ id, filename }) => ({ id, filename }))
        )
      } else {
        if (this.activeFile || this.operations.active || this.operations.snapshot?.cleanupPending)
          throw new Error('Wait for the current package operation to finish.')
        if (request.action === 'retry-import') {
          const pending = this.pendingUseCase
          if (pending && pending.requestId === this.operations.snapshot?.importRequestId) {
            return this.import(
              pending.callerId,
              pending.originClientId,
              pending.target,
              pending.source
            ).then(() => this.operations.snapshot)
          }
          if (
            !this.lastImportFile ||
            this.operations.snapshot?.importRequestId !== this.lastImportFile.id
          )
            throw new Error('No opened package is available.')
          this.pendingFiles = this.pendingFiles.filter(
            (file) => file.path !== this.lastImportFile!.path
          )
          this.pendingFiles.unshift(this.lastImportFile)
        }
        this.pumpOpenFiles(true)
      }
      return this.operations.snapshot
    }
    if (request.action === 'retry-cleanup') {
      this.shutdown.signal.throwIfAborted()
      if (this.operations.snapshot?.id === request.operationId) {
        if (!this.operations.snapshot.cleanupPending) return this.operations.snapshot
        if (this.pendingCleanup.size)
          return this.operations.retryCleanup(async (signal) => {
            await this.retryPendingCleanup(signal, request.operationId)
          })
      }
      return this.options.service
        .inspectImportRecovery(request.operationId)
        .then(async (recovery) => {
          if (!recovery) throw new Error('The package operation is no longer available.')
          const receipt = await this.lookupStoredPackageOperation({
            action: 'lookup-agent-operation',
            operationId: request.operationId
          })
          await this.withPackageCleanupWrite(request.operationId, () =>
            this.options.service.recover({ operationId: request.operationId })
          )
          if (receipt?.kind === 'import' && receipt.agent?.sourcePath) {
            const updated: PackageOperationSnapshot = {
              ...receipt,
              ...(recovery.committed
                ? {
                    state: 'succeeded',
                    agent: { ...receipt.agent, failure: undefined },
                    result: {
                      ...receipt.result,
                      recovery: undefined,
                      imported: { projectId: recovery.projectId, sessionId: recovery.sessionId }
                    },
                    error: undefined
                  }
                : {}),
              cleanupPending: false
            }
            await this.persistImportReceipt(updated)
            return updated
          }
          return this.recoverySnapshot(recovery, undefined, false)
        })
    }
    if (
      request.action === 'inspect-attachment-resource' ||
      request.action === 'inspect-attachment-upload'
    ) {
      const snapshot = this.operations.snapshot
      const resources = this.options.service.options.resources
      const { operationId, kind, pendingId } = request
      if (
        snapshot?.id !== operationId ||
        snapshot.kind !== 'export' ||
        snapshot.state !== 'awaiting-selection' ||
        !snapshot.summary?.packageAttachments ||
        snapshot.summary.packageAttachments.readOnly ||
        (kind !== 'file' && !resources)
      )
        throw new Error('Package attachment selection is unavailable.')
      return (async () => {
        const file = kind === 'file' ? await pendingPackageAttachment(operationId, pendingId) : null
        const inspection =
          kind === 'file' ? undefined : await resources?.inspect(operationId, kind, pendingId)
        const packageResourceProblem = inspection && 'code' in inspection ? inspection : undefined
        const packageResourceUpload = inspection && 'sha256' in inspection ? inspection : undefined
        const current = this.operations.snapshot
        if (current?.id !== operationId || current.state !== 'awaiting-selection') {
          throw new Error('Package attachment selection is unavailable.')
        }
        const candidate = file
          ? {
              file,
              matchContentOnly:
                request.action === 'inspect-attachment-upload'
                  ? request.matchContentOnly
                  : undefined
            }
          : packageResourceUpload
            ? { resource: packageResourceUpload }
            : undefined
        const packageAttachmentDuplicate =
          candidate &&
          (await findPackageAttachmentDuplicate(
            operationId,
            candidate,
            current.summary?.packageAttachments?.index,
            current.packageAttachmentDraft
          ))
        if (packageAttachmentDuplicate || packageResourceProblem) {
          await discardPackageAttachmentTransfers(operationId, [pendingId])
        }
        return {
          ...current,
          summary: undefined,
          files: undefined,
          packageAttachmentDraft: undefined,
          ...(packageAttachmentDuplicate
            ? { packageAttachmentDuplicate }
            : packageResourceProblem
              ? { packageResourceProblem, packageResourceInvalidFormat: true as const }
              : { packageResourceUpload })
        }
      })().catch(async (error: unknown) => {
        await discardPackageAttachmentTransfers(operationId, [pendingId])
        throw error
      })
    }
    if (
      request.action === 'read-attachment-note-page' ||
      request.action === 'read-legacy-attachment-html'
    ) {
      const snapshot = this.operations.snapshot
      if (
        snapshot?.id !== request.operationId ||
        snapshot.kind !== 'export' ||
        snapshot.state !== 'awaiting-selection' ||
        !snapshot.summary?.packageAttachments ||
        !snapshot.session
      )
        throw new Error('Package attachment selection is unavailable.')
      const session = snapshot.session
      const { index, legacyHtmlSource, readOnly } = snapshot.summary.packageAttachments
      if (request.action === 'read-legacy-attachment-html') {
        const { operationId, baseRevision } = request
        if (readOnly || !legacyHtmlSource || index?.revision !== baseRevision)
          throw new Error('Package attachment selection is unavailable.')
        return this.options.service.packageAttachments
          .readLegacyHtml(session, baseRevision, legacyHtmlSource)
          .then((bytes) => {
            const current = this.operations.snapshot
            if (
              current?.id !== operationId ||
              current.state !== 'awaiting-selection' ||
              current.summary?.packageAttachments?.index?.revision !== baseRevision
            )
              throw new Error('Package attachment selection is unavailable.')
            const { id, kind, state, progress } = current
            return {
              id,
              kind,
              state,
              progress,
              htmlDraftBody: { size: bytes.length, content: bytes.toString('base64') }
            }
          })
      }
      const storedFormat = getPackageIntroductionFormat(index)
      return (async () => {
        const readPage = async (
          path: string,
          size: number,
          source: { id: string; sha256: string }
        ): Promise<PackageNotePage> => {
          const page = await readBoundedManagedFilePreview(
            path,
            { path, offset: request.offset, maxBytes: PACKAGE_NOTE_PAGE_BYTES, encoding: 'utf8' },
            'Invalid preview encoding.'
          )
          if (page.size !== size) throw new Error('Package description changed.')
          const end = page.nextOffset ?? page.size
          if (end === request.offset && end !== 0)
            throw new Error('Invalid package description page offset.')
          return { offset: request.offset, end, text: page.content, source }
        }
        const packageNotePage = await (async () => {
          if (request.pendingId) {
            const upload = await pendingPackageAttachment(request.operationId, request.pendingId)
            if (
              !upload.checksum ||
              packageAttachmentKey(safePackageAttachmentName(upload.originalName)) !==
                PACKAGE_NOTE_FILENAME
            )
              throw new Error('Invalid package description.')
            return readPage(upload.path, upload.size, { id: upload.id, sha256: upload.checksum })
          }
          const note = getPackageIntroduction(index)
          if (!note || storedFormat !== 'md') throw new Error('Unknown package description.')
          return this.options.service.packageAttachments.withFile(
            session,
            note.id,
            note.sha256,
            (file, path) => readPage(path, file.size, { id: file.id, sha256: file.sha256 })
          )
        })()
        const current = this.operations.snapshot
        if (current?.id !== request.operationId || current.state !== 'awaiting-selection')
          throw new Error('Package attachment selection is unavailable.')
        return {
          ...current,
          summary: undefined,
          files: undefined,
          packageAttachmentDraft: undefined,
          packageNotePage
        }
      })()
    }
    if (request.action === 'delete-attachment' || request.action === 'delete-attachment-folder') {
      return this.operations.deleteAttachment(request, (session, target, revision) =>
        this.options.withDataRootWrite(async () => {
          const store = this.options.service.packageAttachments
          const index =
            'attachmentId' in target
              ? await store.remove(session, target.attachmentId, revision)
              : await store.removeFolder(session, target, revision)
          if ('pendingIds' in target)
            await discardPackageAttachmentTransfers(request.operationId, target.pendingIds)
          if (index && index.revision !== revision)
            this.options.onAttachmentsCommitted?.(session.projectId, 'delete')
          return index
        })
      )
    }
    if (request.action === 'update-attachment-draft') {
      const previous = this.operations.snapshot?.packageAttachmentDraft
      const before = [
        ...(previous?.files.flatMap((f) => (f.pendingId ? [f.pendingId] : [])) ?? []),
        ...(previous?.resourceUploads?.map((f) => f.pendingId) ?? [])
      ]
      const result = this.operations.respond(request)
      // Switching formats parks the other draft. Only a replacement within
      // the same format retires its previous directory.
      const format =
        request.draft.introductionFormat ??
        getPackageIntroductionFormat(this.operations.snapshot?.summary?.packageAttachments?.index)
      if (this.introductionUploads?.operationId !== request.operationId)
        this.introductionUploads = { operationId: request.operationId, md: [], html: [] }
      before.push(...this.introductionUploads[format])
      this.introductionUploads[format] = request.draft.folderUploads?.map((a) => a.pendingId) ?? []
      const after = new Set([
        ...this.introductionUploads.md,
        ...this.introductionUploads.html,
        ...request.draft.files.map((f) => f.pendingId),
        ...(request.draft.resourceUploads?.map((f) => f.pendingId) ?? [])
      ])
      return discardPackageAttachmentTransfers(
        request.operationId,
        before.filter((id) => !after.has(id))
      ).then(() => result)
    }
    if (request.action !== 'reveal') return this.operations.respond(request, desktopCallerId)
    const snapshot = this.operations.snapshot
    if (
      snapshot?.id !== request.operationId ||
      snapshot.state !== 'succeeded' ||
      !snapshot.result?.filePath
    )
      throw new Error('No completed export is available.')
    return desktopShellInteraction()
      .revealPath(snapshot.result.filePath)
      .then(() => snapshot)
  }

  private withPackageCleanupWrite<T>(
    operationId: string,
    work: () => Promise<T>,
    options?: DataRootWriteOptions
  ): Promise<T> {
    if (this.options.withPackageCleanupWrite) {
      return options === undefined
        ? this.options.withPackageCleanupWrite(operationId, work)
        : this.options.withPackageCleanupWrite(operationId, work, options)
    }
    return options === undefined
      ? this.options.withDataRootWrite(work)
      : this.options.withDataRootWrite(work, {}, options)
  }

  private recoverySnapshot(
    recovery: SessionPackageImportRecovery | undefined,
    correlationId: string | undefined,
    cleanupPending: boolean
  ): PackageOperationSnapshot | null {
    if (!recovery) return null
    const session = recovery.committed
      ? { projectId: recovery.projectId, sessionId: recovery.sessionId }
      : undefined
    return {
      id: recovery.operationId,
      kind: 'import',
      state: recovery.committed ? 'succeeded' : 'failed',
      ...(correlationId || !recovery.committed
        ? {
            agent: {
              correlationId: correlationId ?? recovery.operationId,
              ...(recovery.committed ? {} : { failure: 'import-unconfirmed' as const })
            }
          }
        : {}),
      importTarget: { projectId: recovery.projectId },
      progress: { phase: 'cleaning' },
      ...(session
        ? { result: { imported: session } }
        : { result: { recovery: { ...recovery, outcome: 'unconfirmed' as const } } }),
      ...(session ? { cleanupPending } : {})
    }
  }

  hasActiveTransfer(): boolean {
    const snapshot = this.operations.snapshot
    return (
      this.operations.active &&
      !(
        snapshot?.kind === 'import' &&
        snapshot.state === 'awaiting-selection' &&
        snapshot.progress.phase === 'selecting'
      )
    )
  }

  async close(): Promise<void> {
    const sources = [...this.pendingFiles, this.lastImportFile, this.activeFile]
    this.pendingFiles = []
    this.lastImportFile = undefined
    this.operations.cancel()
    this.shutdown.abort(new Error('Session package desktop is closed.'))
    await this.operations.close()
    await this.operation
    await this.enqueueing
    for (const source of sources) await source?.onReleased?.()
    const pendingCleanupOperation = this.operations.snapshot
    if (this.pendingCleanup.size && pendingCleanupOperation?.cleanupPending) {
      try {
        await this.operations.retryCleanup(async (signal) => {
          await this.retryPendingCleanup(signal, pendingCleanupOperation.id, {
            waitForAvailability: false
          })
        })
      } catch (error) {
        createLogger('session-package').warn(
          'Session package cleanup remained pending while closing',
          diagnosticErrorFields(error)
        )
      }
    }
    if (this.downloadDirectory) await rm(this.downloadDirectory, { recursive: true, force: true })
  }

  private respondToExportReview(
    request: Extract<PackageOperationRequest, { action: 'respond-export-review' }>
  ): PackageOperationSnapshot {
    const snapshot = this.operations.snapshot
    const review = snapshot?.sensitiveExportReview
    const recorded = snapshot?.sensitiveExportDecision
    if (
      snapshot?.id !== request.operationId ||
      snapshot.kind !== 'export' ||
      snapshot.agent?.destinationPath !== request.destinationPath ||
      request.expiresAt !== (recorded?.expiresAt ?? review?.expiresAt) ||
      request.sizeBytes !== (recorded?.sizeBytes ?? review?.fileDigest.sizeBytes) ||
      request.sha256 !== (recorded?.sha256 ?? review?.fileDigest.checksum)
    )
      throw new ApplicationCommandError(
        'session-package-review-unavailable',
        'The sensitive export review no longer matches this operation, destination, and candidate. Check the original operation.'
      )
    if (recorded?.source === request.source && recorded.decision === request.decision)
      return snapshot
    const pending = this.sensitiveReview
    if (recorded || pending?.confirming)
      throw new ApplicationCommandError(
        'session-package-operation-conflict',
        'This export already has a decision or a native confirmation in progress. Check the original operation.'
      )
    if (
      !review?.agentDetails ||
      review.destination !== request.destinationPath ||
      snapshot.state !== 'awaiting-selection' ||
      pending?.operationId !== request.operationId ||
      pending.signal.aborted ||
      Date.now() >= review.expiresAt
    )
      throw new ApplicationCommandError(
        'session-package-review-unavailable',
        'This sensitive export review expired or is no longer pending. Check the original operation.'
      )
    this.resolveSensitiveReview(pending, { source: request.source, decision: request.decision })
    return this.operations.snapshot!
  }

  private resolveSensitiveReview(
    pending: NonNullable<SessionPackageDesktop['sensitiveReview']>,
    decision: Pick<SensitiveExportDecision, 'source' | 'decision'>
  ): void {
    this.operations.finishSensitiveExportReview(decision)
    pending.resolve(decision.decision === 'approved')
  }

  private async waitForSensitiveReview(
    evidence: SensitiveContentEvidence[],
    review: Omit<NonNullable<PackageOperationSnapshot['sensitiveExportReview']>, 'expiresAt'>,
    signal: AbortSignal
  ): Promise<void> {
    const choice = Promise.withResolvers<boolean>()
    const expiresAt = Date.now() + sensitiveReviewTimeoutMs
    const timeout = AbortSignal.timeout(sensitiveReviewTimeoutMs)
    const reviewSignal = AbortSignal.any([signal, this.shutdown.signal, timeout])
    this.sensitiveReview = {
      operationId: this.operations.snapshot!.id,
      signal: reviewSignal,
      resolve: choice.resolve,
      confirming: false
    }
    try {
      const decision = this.nativeDialog(choice.promise, reviewSignal)
      this.operations.requestSensitiveExportReview({ ...review, expiresAt }, evidence)
      if (!(await decision)) this.operations.cancel()
    } catch (error) {
      if (!timeout.aborted) throw error
      this.operations.setAgentFailure('export-review-expired')
      this.operations.cancel()
    } finally {
      this.sensitiveReview = undefined
      this.operations.finishSensitiveExportReview()
    }
    signal.throwIfAborted()
  }

  private async acceptCleanup<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work()
    } catch (error) {
      if (!(error instanceof PackageCleanupPendingError)) throw error
      this.pendingCleanup.add(error.retryCleanup)
      this.operations.setCleanupPending(true)
      createLogger('session-package').warn(
        'Session package temporary cleanup pending',
        diagnosticErrorFields(error)
      )
      if ('error' in error.outcome) throw error.outcome.error
      // This private error preserves the result type of the supplied work.
      return error.outcome.value as T
    }
  }

  private async retryPendingCleanup(
    signal?: AbortSignal,
    operationId?: string,
    writeOptions?: DataRootWriteOptions
  ): Promise<void> {
    const write = operationId
      ? (work: () => Promise<void>) => this.withPackageCleanupWrite(operationId, work, writeOptions)
      : (work: () => Promise<void>) => this.options.withDataRootWrite(work, {}, writeOptions)
    await write(async () => {
      const errors: unknown[] = []
      for (const cleanup of this.pendingCleanup) {
        signal?.throwIfAborted()
        try {
          await cleanup()
          this.pendingCleanup.delete(cleanup)
        } catch (error) {
          errors.push(error)
        }
      }
      this.operations.setCleanupPending(this.pendingCleanup.size > 0)
      if (errors.length)
        throw new AggregateError(
          errors,
          this.options.translate('Temporary files could not be removed. Try cleanup again.')
        )
    })
  }

  private async copyArchive(
    source: string,
    destination: string,
    phase: 'copying' | 'saving',
    signal: AbortSignal,
    reservePolicy?: number | ((writeBytes: number) => number)
  ): Promise<PackageFileDigest> {
    return withPackageTransfer(async (transfer) => {
      const size = (await stat(source)).size
      await assertPackageCapacity(dirname(destination), size, reservePolicy)
      return copyFileWithinBudget(
        source,
        destination,
        PACKAGE_MAX_BYTES,
        AbortSignal.any([signal, transfer.signal]),
        (completedBytes) => this.operations.report({ phase, completedBytes, totalBytes: size })
      )
    })
  }

  private async nativeDialog<T>(pending: Promise<T>, operationSignal?: AbortSignal): Promise<T> {
    const signal = AbortSignal.any([
      this.shutdown.signal,
      ...(operationSignal ? [operationSignal] : [])
    ])
    signal.throwIfAborted()
    let onAbort = (): void => undefined
    try {
      return await withPackageTransfer((transfer) =>
        transfer.waitForUser(() =>
          Promise.race([
            pending,
            new Promise<never>((_resolve, reject) => {
              onAbort = () => reject(signal.reason)
              signal.addEventListener('abort', onAbort, { once: true })
            })
          ])
        )
      )
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  // Local Web callers hand the returned path to the renderer for a browser download, so the
  // archive lands in private per-host and per-export directories.
  private async stageDownloadPath(title: string): Promise<string> {
    const root = (this.downloadDirectory ??= await this.createDownloadDirectory())
    await this.pruneStaleDownloads(root)
    const directory = await mkdtemp(join(root, 'export-'))
    const today = new Date()
    const date = [
      today.getFullYear(),
      String(today.getMonth() + 1).padStart(2, '0'),
      String(today.getDate()).padStart(2, '0')
    ].join('-')
    const base = `${sanitizeExportFilename(title || 'Session', 220)}-${date}`
    return join(directory, `${base}.science`)
  }

  private async createDownloadDirectory(): Promise<string> {
    const parent = tmpdir()
    const uid = process.getuid?.()
    const user =
      uid ?? createHash('sha256').update(homedir().toLowerCase()).digest('hex').slice(0, 16)
    const prefix = `open-science-package-exports-v1-${user}-`
    try {
      for await (const entry of await opendir(parent)) {
        if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue
        const match = /^([1-9]\d{0,9})-[A-Za-z0-9]{6}$/.exec(entry.name.slice(prefix.length))
        if (!match) continue
        const pid = Number(match[1])
        if (pid === process.pid || pid > 0x7fff_ffff) continue
        try {
          // Hosts sharing this temp directory must also share a PID namespace.
          process.kill(pid, 0)
          continue
        } catch (error) {
          // A reused PID or an inconclusive liveness check preserves the directory.
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue
        }
        const path = join(parent, entry.name)
        try {
          const info = await lstat(path)
          if (
            info.isDirectory() &&
            (uid === undefined || (info.uid === uid && !(info.mode & 0o077)))
          )
            await rm(path, { recursive: true, force: true })
        } catch {
          // Another host may already have cleaned the directory, or a file is still open.
        }
      }
    } catch {
      // An unreadable temp listing must not block a new export.
    }
    return mkdtemp(join(parent, `${prefix}${process.pid}-`))
  }

  // Staged downloads are ephemeral: drop anything a previous caller never claimed.
  private async pruneStaleDownloads(directory: string): Promise<void> {
    try {
      const cutoff = Date.now() - 60 * 60 * 1000
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith('export-')) continue
        try {
          const path = join(directory, entry.name)
          const info = await stat(path)
          if (info.mtimeMs < cutoff) await rm(path, { recursive: true, force: true })
        } catch {
          // A racing download or unreadable entry must not block this export.
        }
      }
    } catch {
      // Best-effort cleanup: a missing or unreadable directory only delays pruning.
    }
  }

  private staged<T>(
    work: (directory: string) => Promise<T>,
    request?: SessionPackageRequest,
    temporaryRoot = this.options.service.packageTemporaryRoot ?? tmpdir(),
    beforeStage?: () => Promise<void>
  ): Promise<T> {
    if (this.shutdown.signal.aborted) return Promise.reject(this.shutdown.signal.reason)
    if (this.busy)
      return Promise.reject(new Error('A Session package operation is already in progress.'))
    const result = withPackageTransfer(
      () => this.stagedNow(work, request, temporaryRoot, beforeStage),
      () => this.operations.transferBytesPerSecond,
      this.operations.reportIo
    )
    this.operation = result.catch(() => undefined)
    return result
  }

  private async stagedNow<T>(
    work: (directory: string) => Promise<T>,
    request: SessionPackageRequest | undefined,
    temporaryRoot: string,
    beforeStage?: () => Promise<void>
  ): Promise<T> {
    this.busy = true
    try {
      await beforeStage?.()
      if (temporaryRoot === this.options.service.packageTemporaryRoot)
        await this.options.service.ensurePackageTemporaryRoot()
      else await mkdir(temporaryRoot, { recursive: true, mode: 0o700 })
      const directory = await createOwnedTemporaryDirectory(
        temporaryRoot,
        'open-science-package-dialog-'
      )
      return await this.acceptCleanup(() =>
        withPackageCleanup(
          async () => {
            this.shutdown.signal.throwIfAborted()
            return work(directory)
          },
          () => rm(directory, { recursive: true, force: true })
        )
      )
    } catch (error) {
      this.failOperation(error, request)
    } finally {
      this.busy = false
    }
  }

  // Preflight validation and staged operations share the same user-facing error conversion.
  private failOperation(error: unknown, request?: SessionPackageRequest): never {
    if (error instanceof PackageSensitiveContentError)
      this.operations.setAgentFailure('requires-user')
    if (error instanceof SensitiveExportCandidateChangedError)
      this.operations.setAgentFailure('content-changed')
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST')
      this.operations.setAgentFailure('destination-conflict')
    if (error instanceof PackageSensitiveContentError && request && error.evidence) {
      this.operations.setSensitiveContent([error.evidence])
      this.reportSensitiveContent(request, [error.evidence], error)
    }
    const detail = error instanceof Error ? error.message : ''
    const snapshot = this.operations.snapshot
    createLogger('session-package').warn('Session package operation failed', {
      ...diagnosticErrorFields(error),
      operationId: snapshot?.id,
      phase: snapshot?.progress.phase,
      importStage: snapshot?.progress.importStage,
      ...(error instanceof SessionExportBlockedError ? { reason: error.reason } : {}),
      ...(safeFailureMessages.has(detail) ? { error: { message: detail } } : {})
    })
    const translate = this.options.translate
    const blocked = (message: string): PackageExportBlockedError =>
      new PackageExportBlockedError(message, { cause: error })
    if (error instanceof SessionExportBlockedError)
      throw blocked(sessionExportBlockerMessage(error.reason, translate))
    if (request && error instanceof ArchiveAvailabilityError)
      throw blocked(
        error.code === 'project-archived'
          ? translate('Restore the archived project, then export again.')
          : translate('Restore the archived session, then export again.')
      )
    if (detail === PACKAGE_REQUIRES_UPDATE) {
      this.operations.setAgentFailure('requires-update')
      throw new Error(
        translate(
          'This Session package requires a newer version of Open Science. Update Open Science, then try importing it again.'
        ),
        { cause: error }
      )
    }
    if (isInvalidPackageArchive(error)) {
      this.operations.setAgentFailure('invalid-archive')
      throw new ApplicationCommandError(
        'session-package-invalid-archive',
        translate('The selected file is not a valid Session package.'),
        undefined,
        { cause: error }
      )
    }
    if (snapshot?.kind === 'import') {
      if (detail.startsWith(PACKAGE_DOT_SLASH_MEMBER))
        this.operations.setAgentFailure('invalid-member-name')
      if (detail.startsWith(PACKAGE_RO_CRATE_MISMATCH))
        this.operations.setAgentFailure('ro-crate-mismatch')
      if (
        detail.startsWith(PACKAGE_DOT_SLASH_MEMBER) ||
        detail.startsWith(PACKAGE_RO_CRATE_MISMATCH)
      )
        void this.persistImportReceipt(this.operations.snapshot!)
    }
    if (error instanceof PackageSourceUnavailableError) {
      this.operations.setAgentFailure('source-unavailable')
      throw new ApplicationCommandError(
        'session-package-source-unavailable',
        translate(
          'The original package is unavailable. It may have been moved, deleted, or become unreadable. Choose another package.'
        ),
        undefined,
        { cause: error }
      )
    }
    if (error instanceof PackageCapacityError) {
      if (snapshot?.useCaseDownload)
        throw new Error(
          translate(
            'Not enough disk space to download this example ({{required}} needed, {{available}} available). Free up at least {{shortfall}}, then try again.',
            {
              required: formatPackageBytes(error.requiredBytes),
              available: formatPackageBytes(error.freeBytes),
              shortfall: formatPackageBytes(error.requiredBytes - error.freeBytes)
            }
          ),
          { cause: error }
        )
      throw new Error(
        translate(
          'Not enough disk space at {{path}}. The next stage needs at least {{required}} available, including reserved free space; {{available}} is available. Free up at least {{shortfall}}, then try again.',
          {
            path: error.directory,
            required: formatPackageBytes(error.requiredBytes),
            available: formatPackageBytes(error.freeBytes),
            shortfall: formatPackageBytes(error.requiredBytes - error.freeBytes)
          }
        ),
        { cause: error }
      )
    }
    if (error instanceof UseCaseDownloadError) {
      switch (error.reason) {
        case 'manifest':
          throw new Error(
            translate('Could not load the example catalog. Check your connection and try again.'),
            { cause: error }
          )
        case 'unavailable':
          throw new Error(
            translate('This example is currently unavailable. Refresh the list and try again.'),
            { cause: error }
          )
        case 'timeout':
          throw new Error(
            translate('The example download timed out. Check your connection and try again.'),
            { cause: error }
          )
        case 'network':
          throw new Error(
            translate(
              'Network error while downloading this example. Check your connection or proxy, then try again.'
            ),
            { cause: error }
          )
        case 'server':
          throw new Error(translate('The example server returned an error. Try again shortly.'), {
            cause: error
          })
        case 'verification':
          throw new Error(
            translate('The downloaded example failed verification. Try again shortly.'),
            { cause: error }
          )
        case 'disk-full':
          throw new Error(
            translate(
              'Not enough disk space to download this example. Free up space and try again.'
            ),
            { cause: error }
          )
        case 'storage':
          throw new Error(
            translate(
              'Could not save the downloaded example to temporary storage. Check folder permissions and try again.'
            ),
            { cause: error }
          )
      }
    }
    if (detail === 'Wait for the application handoff to finish before transferring research.') {
      const message = translate(
        'Wait for the application handoff to finish before transferring research.'
      )
      if (request) throw blocked(message)
      throw new Error(message, { cause: error })
    }
    if (detail.startsWith('An excluded file also exists'))
      throw new Error(
        translate(
          'An excluded file also exists in retained research evidence. Include that file to export this Session.'
        ),
        { cause: error }
      )
    if (error instanceof PackageSensitiveContentError) {
      const rules = {
        field: translate('Credential-like field value'),
        assignment: translate('Credential-like assignment'),
        url: translate('Credential-like URL'),
        token: translate('Credential-like token')
      }
      throw new Error(
        translate(
          'Sensitive content detected at {{location}}. Check: {{rule}}. Review it before exporting the Session package.',
          {
            location: error.location,
            rule: rules[error.rule]
          }
        ),
        { cause: error }
      )
    }
    if (error instanceof SensitiveExportCandidateChangedError)
      throw new Error(translate('The package changed after review. No file was published.'), {
        cause: error
      })
    if (error instanceof TeamCaseFailure) {
      throw new Error(translateTeamCaseUploadError(error.errorCode, translate), { cause: error })
    }
    if (request) {
      let message: string | undefined
      switch (detail) {
        case 'Legacy file references must have immutable Versions before packaging.':
        case 'Legacy attachments must have immutable Versions before packaging.':
          throw blocked(
            translate(
              'A historical file reference in this session has no immutable version. Use Export conversation to save the messages.'
            )
          )
        case 'Wait for the scheduled task to finish before exporting.':
          throw blocked(translate('A scheduled task is running. Export again after it finishes.'))
        case 'Wait for the compute job to finish before exporting.':
          throw blocked(sessionExportBlockerMessage('compute', translate))
        case 'Wait for Notebook runs to finish before exporting.':
          throw blocked(sessionExportBlockerMessage('notebook', translate))
        case 'Wait for image tasks to finish before exporting this Session.':
          throw blocked(sessionExportBlockerMessage('image', translate))
        case 'Wait for file writes to finish before exporting.':
          throw blocked(
            translate(
              'A file is still being saved. Wait for the save to finish, then export again.'
            )
          )
        case 'Wait for Reviews to finish before exporting.':
          throw blocked(
            translate('A review is in progress. Export again after the review finishes.')
          )
        case 'The Session is still active.':
        case 'Wait for the Session to finish before exporting it.':
          throw blocked(sessionExportBlockerMessage('pending', translate))
        case 'Session package exceeds the file count limit.':
        case 'Session package contains too many files.':
        case 'Execution file evidence exceeds the package limit.':
          throw blocked(
            translate(
              'This session exceeds the 10,000-file package limit. Use Export conversation to save a copy of the messages.'
            )
          )
        case 'Session package references a missing immutable Version.':
        case 'Session or Notebook references missing file evidence.':
        case 'Required Session package evidence is unavailable.':
        case 'Session package content metadata mismatch.':
        case 'RO-Crate content metadata mismatch.':
          throw blocked(
            translate(
              'This session could not be packaged. Open the session menu and choose Export conversation to save the messages.'
            )
          )
        case 'The Session changed during export. Try again.':
        case 'Research film changed during export.':
          message = translate(
            'The source files or session changed during export. Retry when edits have finished.'
          )
          break
      }
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (snapshot?.progress.phase === 'validating' && (code === 'ENOENT' || code === 'ENOTDIR'))
        message = translate(
          'A file needed for verification is missing. Restart Open-Science and export again. If it still fails, export diagnostics from the session menu.'
        )
      if (code === 'ENOSPC' || code === 'EDQUOT')
        message = translate(
          'There is not enough space to write the package. Free up disk space and export again.'
        )
      if (
        snapshot?.progress.phase === 'saving' &&
        (code === 'EACCES' || code === 'EPERM' || code === 'EROFS')
      )
        message = translate(
          'The package could not be saved in this folder. Choose a writable folder and export again.'
        )
      if (message) throw new Error(message, { cause: error })
      throw blocked(
        translate(
          'Could not create the session package. Export diagnostics from the session menu for troubleshooting.'
        )
      )
    }
    if (detail.startsWith('Wait for') || detail.includes('changed during export'))
      throw new Error(
        translate('Wait for all research activity to finish, then try exporting again.'),
        { cause: error }
      )
    if (snapshot?.useCaseDownload)
      throw new Error(translate('Could not download this example. Try again.', { ns: 'common' }), {
        cause: error
      })
    throw new Error(
      translate(
        'Could not complete the Session package operation. Check the package and available disk space, then try again.'
      ),
      { cause: error }
    )
  }

  private reportSensitiveContent(
    request: SessionPackageRequest,
    evidence: SensitiveContentEvidence[],
    finding: PackageSensitiveContentError
  ): void {
    try {
      this.options.onSensitiveContentFailure?.(
        request,
        evidence,
        finding.source ? [finding.source] : []
      )
    } catch {
      // Diagnostic capture must not change the package operation result.
    }
  }

  fork(
    request: SessionPackageRequest,
    originClientId?: string,
    agent?: AgentPackageOperationReference
  ): Promise<SessionPackageRequest | null> {
    if (this.operations.snapshot?.result?.recovery)
      return Promise.reject(new Error(this.operations.snapshot.error))
    let operationSignal: AbortSignal | undefined
    return this.operations
      .run(
        'fork',
        request,
        async (signal) => {
          operationSignal = signal
          let release: (() => void) | undefined
          try {
            this.options.assertCanStart?.()
            this.operations.setCleanupPending(this.pendingCleanup.size > 0)
            release = await this.options.reserveExport?.(request, signal)
            const result = await withPackageTransfer(
              () =>
                this.options.withDataRootWrite(() =>
                  this.acceptCleanup(() =>
                    this.options.service.fork(request, signal, this.operations.report)
                  )
                ),
              () => this.operations.transferBytesPerSecond,
              this.operations.reportIo
            )
            this.operations.completeResult({ imported: result })
            try {
              await this.options.afterImport(result, originClientId, false)
            } catch (error) {
              createLogger('session-package').warn(
                'Fork published; notification failed',
                diagnosticErrorFields(error)
              )
            }
            return result
          } catch (error) {
            if (error instanceof PackageSensitiveContentError && error.evidence) {
              this.operations.setSensitiveContent([error.evidence])
              try {
                this.options.onSensitiveContentFailure?.(
                  request,
                  [error.evidence],
                  error.source ? [error.source] : []
                )
              } catch {
                // Diagnostic capture must not change the package operation result.
              }
            }
            if (error instanceof ForkRecoveryRequiredError) {
              this.operations.completeResult({ recovery: error.recovery })
              throw new Error(
                this.options.translate(
                  'Fork publication needs recovery (operation {{operationId}}, Session {{sessionId}}). Restart the app to recover this attempt before forking again.',
                  error.recovery
                ),
                { cause: error }
              )
            }
            if (error instanceof ForkPendingApprovalError)
              this.operations.setAgentFailure('fork-waiting-approval')
            if (
              error instanceof NotebookExecutionAdmissionError &&
              error.code === 'NOTEBOOK_EXECUTION_REQUIRES_USER_ACTION'
            )
              this.operations.setAgentFailure('fork-notebook-refused')
            const detail = redactSensitiveText(
              error instanceof Error ? error.message : String(error)
            )
            const reason =
              error instanceof SessionExportBlockedError ||
              detail.startsWith('Wait for') ||
              detail === 'The Session is still active.'
                ? this.options.translate(
                    'Wait for all Session activity and pending approvals to finish before forking.'
                  )
                : detail.length > 1500
                  ? `${detail.slice(0, 1500)}…`
                  : detail
            throw new Error(
              this.options.translate('Could not fork this Session: {{reason}}', { reason }),
              { cause: error }
            )
          } finally {
            release?.()
          }
        },
        undefined,
        undefined,
        undefined,
        undefined,
        agent
      )
      .catch((error) => {
        if (
          operationSignal?.aborted &&
          !this.shutdown.signal.aborted &&
          !this.operations.snapshot?.result?.recovery
        )
          return null
        throw error
      })
  }

  export(
    request: SessionPackageRequest,
    callerId?: string,
    destinationPath?: string,
    options?: { stageDownload?: boolean }
  ): Promise<SessionPackageExportResult> {
    return this.exportWithPolicy(
      request,
      callerId,
      destinationPath,
      options?.stageDownload ?? false
    )
  }

  private exportWithPolicy(
    request: SessionPackageRequest,
    callerId?: string,
    destinationPath?: string,
    stage = false,
    agent?: AgentPackageOperationReference
  ): Promise<SessionPackageExportResult> {
    let operationSignal: AbortSignal | undefined
    return this.operations
      .run(
        'export',
        request,
        async (signal) => {
          operationSignal = signal
          const attachmentOperationId = this.operations.snapshot!.id
          let preparedAttachments: PreparedAttachmentExport | undefined
          const publishPreparedAttachments = async (): Promise<void> => {
            const prepared = preparedAttachments
            if (!prepared) return
            preparedAttachments = undefined
            const publish = async (): Promise<void> => {
              await prepared.publish()
              this.options.onAttachmentsCommitted?.(request.projectId)
            }
            await this.acceptCleanup(async () => {
              try {
                await this.options.withDataRootWrite(publish)
              } catch (error) {
                // Delivery succeeded. Retry local publication without resending the archive.
                throw new PackageCleanupPendingError({ value: undefined }, publish, error)
              }
            })
          }
          let release: (() => void) | undefined
          try {
            this.options.assertCanStart?.()
            this.operations.setCleanupPending(this.pendingCleanup.size > 0)
            release = await this.options.reserveExport?.(request, signal)
          } catch (error) {
            this.failOperation(error, request)
          }
          try {
            return await this.staged(async (directory) => {
              const archive = join(directory, 'session.science')
              let filePath: string | undefined = destinationPath
              let teamCaseTarget: TeamCaseUploadMetadata | undefined
              let sessionTitle: string | undefined
              let sensitiveFinding: PackageSensitiveContentError | undefined
              const localSave = (): boolean =>
                Boolean(filePath && !destinationPath && !agent && !stage && !teamCaseTarget)
              let archivedDigest: PackageFileDigest | undefined
              const evidence: SensitiveContentEvidence[] = []
              const { webOmissions, fileCount } = await this.options.withDataRootWrite(() =>
                this.acceptCleanup(() =>
                  this.options.service.exportTo(request, archive, {
                    resolveWebPolicy: resolveSessionPackageWebPolicy,
                    onArchiveDigest: (digest) => {
                      archivedDigest = digest
                    },
                    archiveDestination: () => (localSave() ? filePath! : archive),
                    attachmentSnapshot: () => preparedAttachments,
                    onSensitiveContent: (finding) => {
                      sensitiveFinding ??= finding
                      if (finding.evidence && evidence.length < 20) evidence.push(finding.evidence)
                    },
                    signal,
                    onProgress: this.operations.report,
                    // Headless callers with an explicit destination include all files.
                    ...(destinationPath
                      ? {}
                      : {
                          selectFiles: async (files, budgetSignal, summary, title) => {
                            beginPackageAttachmentTransfers(attachmentOperationId, request)
                            let excluded: import('../../shared/session-package').PackageFileSelection
                            let localDestination: string | undefined
                            for (;;) {
                              const {
                                packageAttachments: attachmentSelection,
                                desktopCallerId,
                                ...selection
                              } = await this.operations.selectFiles(
                                files,
                                budgetSignal,
                                summary,
                                title
                              )
                              excluded = selection
                              const requestedDraft = this.operations.attachmentDraft
                              const selectedUpload = this.operations.uploadTarget
                              if (!selectedUpload && !stage && !localDestination) {
                                this.operations.report({ phase: 'choosing-location' })
                                signal.throwIfAborted()
                                // The current selection owns the dialog even if the initiating renderer reloaded.
                                const dialogSignal = AbortSignal.any([signal, budgetSignal])
                                const selected = await this.nativeDialog(
                                  desktopFileInteraction().chooseSavePath(
                                    {
                                      title: this.options.translate('Export Session package'),
                                      defaultPath: formatExportArchiveFilename(title),
                                      filters: [
                                        { name: 'Open-Science Session', extensions: ['science'] }
                                      ]
                                    },
                                    desktopCallerId ?? callerId,
                                    dialogSignal
                                  ),
                                  dialogSignal
                                )
                                if (selected.canceled || !selected.filePath) {
                                  if (requestedDraft) continue
                                  this.operations.cancel()
                                  signal.throwIfAborted()
                                }
                                localDestination = selected.filePath
                              }
                              const index = attachmentSelection?.index
                              const draft: PackageAttachmentDraft | undefined =
                                requestedDraft ??
                                (attachmentSelection &&
                                !attachmentSelection.readOnly &&
                                (attachmentSelection.resources?.length ||
                                  legacySpecialistResources(index ?? null).length)
                                  ? packageAttachmentDraftFromIndex(index)
                                  : undefined)
                              if (!draft) {
                                if (attachmentSelection)
                                  await this.options.service.packageAttachments.lockExport(request)
                                break
                              }
                              if (!attachmentSelection || attachmentSelection.readOnly)
                                throw new Error('Package attachment selection is read-only.')
                              try {
                                const prepared = this.options.service.options.resources?.prepare(
                                  attachmentOperationId,
                                  attachmentSelection.resources ?? [],
                                  index ?? null,
                                  draft,
                                  budgetSignal
                                )
                                preparedAttachments =
                                  await this.options.service.packageAttachments.commit(
                                    request,
                                    attachmentOperationId,
                                    draft,
                                    'stage-format-change',
                                    prepared,
                                    AbortSignal.any([signal, budgetSignal])
                                  )
                                excluded = {
                                  ...excluded,
                                  excludedAttachmentResourceKeys: draft.excludedResourceKeys
                                }
                                if (!preparedAttachments)
                                  this.options.onAttachmentsCommitted?.(request.projectId)
                                await discardPackageAttachmentTransfers(attachmentOperationId)
                                break
                              } catch (error) {
                                signal.throwIfAborted()
                                budgetSignal.throwIfAborted()
                                const fresh =
                                  await this.options.service.packageAttachments.selection(
                                    request,
                                    false
                                  )
                                const oldRevision = draft.baseRevision
                                draft.baseRevision = fresh.index?.revision ?? 0
                                if (oldRevision !== draft.baseRevision) {
                                  const ids = new Set(fresh.index?.files.map((f) => f.id))
                                  draft.files = draft.files.flatMap((f) =>
                                    !f.id || ids.has(f.id)
                                      ? [f]
                                      : f.pendingId
                                        ? [{ ...f, id: undefined }]
                                        : []
                                  )
                                  const freshNote = getPackageIntroduction(fresh.index)
                                  for (const file of fresh.index?.files ?? []) {
                                    if (draft.files.some((f) => f.id === file.id)) continue
                                    const replacement =
                                      file === freshNote &&
                                      draft.files.find(
                                        (f) =>
                                          !f.id &&
                                          f.pendingId &&
                                          !f.deleted &&
                                          packageAttachmentKey(
                                            safePackageAttachmentName(f.originalName)
                                          ) === file.name
                                      )
                                    if (replacement) replacement.id = file.id
                                    else
                                      draft.files.push({
                                        id: file.id,
                                        originalName: file.originalName,
                                        size: file.size,
                                        categoryId: file.categoryId
                                      })
                                  }
                                }
                                summary = {
                                  ...summary,
                                  packageAttachments: {
                                    ...fresh,
                                    resources: attachmentSelection?.resources
                                  }
                                }
                                this.operations.restoreAttachmentDraft(
                                  draft,
                                  draft.introductionFormat ??
                                    getPackageIntroductionFormat(fresh.index),
                                  error instanceof Error ? error.message : String(error)
                                )
                              }
                            }
                            const selectedUpload = this.operations.uploadTarget
                            if (selectedUpload) {
                              signal.throwIfAborted()
                              teamCaseTarget = selectedUpload
                              sessionTitle = title
                              this.operations.report({ phase: 'preparing' })
                              return excluded
                            }
                            if (stage) {
                              // Local Web callers download the staged archive from the renderer;
                              // a headless host has no native dialog to ask for a destination.
                              signal.throwIfAborted()
                              filePath = await this.stageDownloadPath(title)
                              this.operations.report({ phase: 'preparing' })
                              return excluded
                            }
                            filePath = localDestination
                            this.operations.report({ phase: 'preparing' })
                            return excluded
                          }
                        })
                  })
                )
              )
              if (localSave()) {
                await publishPreparedAttachments()
                if (sensitiveFinding) {
                  this.reportSensitiveContent(request, evidence, sensitiveFinding)
                  this.operations.setSensitiveContent(evidence)
                }
                this.operations.completeResult({
                  filePath,
                  ...(webOmissions?.length ? { webOmissions } : {})
                })
                return { saved: true, filePath }
              }
              signal.throwIfAborted()
              let reviewedDigest: PackageFileDigest | undefined
              if (sensitiveFinding) {
                this.reportSensitiveContent(request, evidence, sensitiveFinding)
                reviewedDigest =
                  archivedDigest ??
                  (await digestFileWithinBudget(archive, PACKAGE_MAX_BYTES, signal))
                await this.waitForSensitiveReview(
                  evidence,
                  {
                    destination: teamCaseTarget?.name ?? (stage ? undefined : filePath),
                    fileDigest: reviewedDigest,
                    ...(agent
                      ? {
                          agentDetails: {
                            fileScope: { fileCount, includesSessionHistory: true },
                            // Never send content snippets, storage keys or secret fingerprints to
                            // the external Agent. They are not needed to decide about these bytes.
                            findings: evidence.map(({ sourceStorageKey, location, rule }) => ({
                              source: sourceStorageKey
                                ? 'research_file'
                                : location.startsWith('session.json')
                                  ? 'session_metadata'
                                  : 'package_metadata',
                              rule
                            }))
                          }
                        }
                      : {})
                  },
                  signal
                )
              }
              const checkReviewedDigest = (actual: PackageFileDigest): void => {
                if (
                  reviewedDigest &&
                  (actual.sizeBytes !== reviewedDigest.sizeBytes ||
                    actual.checksum !== reviewedDigest.checksum)
                )
                  throw new SensitiveExportCandidateChangedError()
              }
              const omissionResult = webOmissions?.length ? { webOmissions } : {}
              if (teamCaseTarget) {
                const uploader = this.resolveTeamCaseUploader()
                if (!uploader) throw new TeamCaseFailure('unconfigured')
                let archivePath = archive
                if (reviewedDigest) {
                  // The uploader streams the path after this check; isolate the verified bytes
                  // from the candidate that was held while the user was reviewing it.
                  archivePath = join(directory, 'confirmed.science')
                  checkReviewedDigest(
                    await this.copyArchive(archive, archivePath, 'saving', signal)
                  )
                  await rm(archive)
                }
                const archiveStats = await stat(archivePath)
                signal.throwIfAborted()
                const filename = formatExportArchiveFilename(
                  teamCaseTarget.name || sessionTitle || 'Session'
                )
                this.operations.report({
                  phase: 'uploading',
                  completedBytes: 0,
                  totalBytes: archiveStats.size
                })
                const uploadSignal = AbortSignal.any([signal, this.shutdown.signal])
                const uploaded = await uploader(
                  {
                    archivePath,
                    filename,
                    name: teamCaseTarget.name,
                    description: teamCaseTarget.description,
                    clientUploadId: `upload-${this.operations.snapshot!.id}`,
                    onProgress: (completedBytes, totalBytes) => {
                      if (!uploadSignal.aborted)
                        this.operations.report({ phase: 'uploading', completedBytes, totalBytes })
                    }
                  },
                  uploadSignal
                )
                await publishPreparedAttachments()
                signal.throwIfAborted()
                const uploadedCase = { id: uploaded.id, name: uploaded.name, code: uploaded.code }
                this.operations.completeResult({ uploadedCase, ...omissionResult })
                return { saved: true, uploadedCase }
              }
              if (!filePath) throw new Error('No export destination was selected.')
              this.operations.report({ phase: 'saving' })
              let fileDigest: PackageFileDigest | undefined
              await publishUserFile(
                filePath,
                async (temporary) => {
                  fileDigest = await this.copyArchive(archive, temporary, 'saving', signal)
                  checkReviewedDigest(fileDigest)
                },
                {
                  exclusive: Boolean(agent),
                  signal,
                  validateDestination: async () => signal.throwIfAborted()
                }
              )
              await publishPreparedAttachments()
              if (agent && fileDigest && this.options.exportReceiptProfile) {
                const { id: operationId, sensitiveExportDecision } = this.operations.snapshot!
                try {
                  await saveExportReceipt(this.options.exportReceiptProfile, {
                    operationId,
                    correlationId: agent.correlationId,
                    session: request,
                    destinationPath: filePath,
                    fileDigest,
                    sensitiveExportDecision
                  })
                } catch (error) {
                  this.operations.setAgentFailure('export-receipt-unconfirmed')
                  createLogger('session-package').warn('Export receipt could not be saved', {
                    operationId,
                    ...diagnosticErrorFields(error)
                  })
                }
              }
              this.operations.completeResult({
                filePath,
                ...(agent && fileDigest ? { fileDigest } : {}),
                ...omissionResult
              })
              return { saved: true, filePath }
            }, request)
          } finally {
            try {
              await preparedAttachments?.discard()
            } finally {
              release?.()
              if (this.introductionUploads?.operationId === attachmentOperationId)
                this.introductionUploads = undefined
              await discardPackageAttachmentTransfers(attachmentOperationId)
            }
          }
        },
        undefined,
        undefined,
        undefined,
        destinationPath ? 'local' : undefined,
        agent
      )
      .catch((error) => {
        if (operationSignal?.aborted && !this.shutdown.signal.aborted) return { saved: false }
        throw error
      })
  }

  import(
    callerId?: string,
    originClientId?: string,
    target: import('../../shared/session-package').SessionPackageImportRequest = {},
    source?: string | UseCaseSource,
    options?: {
      readonly nonInteractive?: true
      readonly onReleased?: () => Promise<void>
      readonly validateBeforeTarget?: boolean
      readonly agent?: AgentPackageOperationReference
    }
  ): Promise<SessionPackageImportResult> {
    let sourcePath = typeof source === 'string' ? source : undefined
    const useCase = typeof source === 'object' ? source.useCase : undefined
    const nonInteractive = options?.nonInteractive === true
    const validateBeforeTarget = Boolean(useCase || options?.validateBeforeTarget)
    let released: Promise<void> | undefined
    let releaseSource = options?.onReleased ? () => (released ??= options.onReleased!()) : undefined
    let operationSignal: AbortSignal | undefined
    let importFile: NativeImportFile | undefined
    let packageSummary: SessionPackageSummary | undefined
    const rememberSource = async (path: string): Promise<void> => {
      const id = this.operations.snapshot?.importRequestId ?? this.activeFile?.id ?? randomUUID()
      if (this.lastImportFile?.path !== path) await this.lastImportFile?.onReleased?.()
      const onReleased =
        this.activeFile?.path === path
          ? this.activeFile.onReleased
          : (releaseSource ??
            (this.lastImportFile?.path === path ? this.lastImportFile.onReleased : undefined))
      // Only a queued retry owns the previous handle. An explicit import of the same path
      // remains a new request, and changing its destination cannot inherit recovery authority.
      const recovery =
        this.activeFile?.path === path &&
        this.activeFile.target?.projectId === target.projectId &&
        this.activeFile.target?.projectName === target.projectName
          ? this.activeFile.recovery
          : undefined
      this.lastImportFile = {
        id,
        path,
        filename: basename(path),
        target: { ...target },
        originClientId,
        onReleased,
        validateBeforeTarget,
        recovery
      }
      importFile = this.lastImportFile
      this.operations.setImportSource(id, basename(path), target)
    }
    const completeImport = async (
      result: SessionPackageRequest
    ): Promise<SessionPackageRequest> => {
      this.operations.completeResult({
        imported: result,
        ...(packageSummary ? { packageSummary } : {})
      })
      try {
        await this.options.afterImport(result, originClientId, !target.projectId)
      } catch (error) {
        createLogger('session-package').warn(
          'Imported Session notification failed',
          diagnosticErrorFields(error)
        )
      }
      return result
    }
    return this.operations
      .run(
        'import',
        undefined,
        async (signal) => {
          operationSignal = signal
          // Catalog downloads share the operation lock, progress, cancellation and retry ownership.
          if (useCase) {
            try {
              this.options.assertCanStart?.()
            } catch (error) {
              this.failOperation(error)
            }
            const requestId = randomUUID()
            this.pendingUseCase = {
              requestId,
              source: { useCase },
              target: { ...target },
              callerId,
              originClientId
            }
            this.operations.setImportSource(requestId, `${useCase}.science`, target)
            await this.options.service.preparePackageTemporaryRoot()
            const downloaded = await this.acceptCleanup(() =>
              downloadUseCase(
                useCase,
                signal,
                (completedBytes, totalBytes) =>
                  this.operations.reportUseCaseDownload(completedBytes, totalBytes),
                this.options.service.packageTemporaryRoot ?? tmpdir()
              )
            ).catch((error) => this.failOperation(error))
            this.pendingUseCase = undefined
            sourcePath = downloaded.path
            releaseSource = () =>
              (released ??= this.acceptCleanup(() =>
                withPackageCleanup(async () => undefined, downloaded.release)
              ))
            this.operations.finishUseCaseDownload()
          }
          let release: (() => void) | undefined
          let imported = false
          try {
            if (
              sourcePath &&
              (!isAbsolute(sourcePath) || extname(sourcePath).toLowerCase() !== '.science')
            )
              throw new Error('Invalid Session package path.')
            if (nonInteractive && !sourcePath)
              throw new Error('A package path is required for non-interactive import.')
            if (sourcePath) await rememberSource(sourcePath)
            this.options.assertCanStart?.()
            this.operations.setCleanupPending(this.pendingCleanup.size > 0)
            release = target.projectId
              ? await this.options.reserveImport?.(target.projectId, signal)
              : undefined
            const recovery = importFile?.recovery
            if (recovery) {
              try {
                this.operations.report({ phase: 'importing' })
                const result = await this.options.withDataRootWrite(() =>
                  this.acceptCleanup(() =>
                    recovery.resume(signal).catch((error: unknown) => {
                      if (
                        error instanceof PackageCleanupPendingError &&
                        'value' in error.outcome &&
                        error.outcome.value === undefined
                      )
                        throw new PackageCleanupPendingError(
                          error.outcome,
                          async () => {
                            await error.retryCleanup()
                            importFile!.recovery = undefined
                          },
                          error.cause
                        )
                      throw error
                    })
                  )
                )
                if (result || !this.operations.snapshot?.cleanupPending)
                  importFile!.recovery = undefined
                if (!result) throw recovery
                const completed = await completeImport(result)
                imported = true
                return completed
              } catch (error) {
                this.failOperation(error)
              }
            }
            const result = await this.staged(
              async () => {
                const input = sourcePath!
                await rememberSource(input)
                const info = await stat(input).catch((error: NodeJS.ErrnoException) => {
                  if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code ?? ''))
                    throw new PackageSourceUnavailableError('Package source is unavailable.', {
                      cause: error
                    })
                  throw error
                })
                if (!info.isFile())
                  throw new PackageSourceUnavailableError('Package source is not a file.')
                if (info.size > PACKAGE_MAX_BYTES)
                  throw new Error('Session package exceeds the archive limit.')
                if (!nonInteractive && !target.projectId && !target.projectName) {
                  if (validateBeforeTarget) {
                    this.operations.report({ phase: 'validating' })
                    await this.acceptCleanup(() =>
                      this.options.service.inspect(input, signal, (progress) =>
                        this.operations.report({
                          ...progress,
                          overallPercent: (packageImportPercent(progress) ?? 0) / 4
                        })
                      )
                    )
                  }
                  const selected = await withPackageTransfer((transfer) =>
                    transfer.waitForUser(() =>
                      this.operations.waitForImport({ filename: basename(input) }, transfer.signal)
                    )
                  )
                  signal.throwIfAborted()
                  if (!selected?.projectId && !selected?.projectName)
                    throw new Error('Choose an import destination.')
                  target = selected
                  await rememberSource(input)
                  this.options.assertCanStart?.()
                  if (target.projectId)
                    release = await this.options.reserveImport?.(target.projectId, signal)
                }

                this.operations.report({ phase: 'validating' })
                let importing = false
                const result = await this.options.withDataRootWrite(() =>
                  this.acceptCleanup(() =>
                    this.options.service
                      .importFrom(
                        input,
                        signal,
                        (progress) => {
                          if (progress.phase === 'importing') importing = true
                          this.operations.report(
                            importing && progress.phase === 'validating'
                              ? { ...progress, phase: 'importing' }
                              : progress
                          )
                        },
                        options?.agent
                          ? async ({ omissions, webOmissions, ...summary }) => {
                              packageSummary = {
                                ...summary,
                                omissionCount: omissions.length + (webOmissions?.length ?? 0),
                                externalOmissionCount: omissions.filter(
                                  ({ kind }) => kind === 'external'
                                ).length
                              }
                            }
                          : nonInteractive
                            ? undefined
                            : async (preview, budgetSignal) => {
                                await this.operations.waitForImport(
                                  { preview, filename: basename(input) },
                                  budgetSignal
                                )
                              },
                        target,
                        options?.agent ? this.operations.snapshot?.id : undefined,
                        options?.agent
                          ? (identity) => this.persistImportTarget(identity)
                          : undefined
                      )
                      .catch((error: unknown) => {
                        if (error instanceof PackageImportRecoveryRequiredError) {
                          importFile!.recovery = error
                          this.operations.setAgentFailure('import-unconfirmed')
                        }
                        throw error
                      })
                  )
                )
                return await completeImport(result)
              },
              undefined,
              this.options.service.packageTemporaryRoot ?? tmpdir(),
              async () => {
                if (sourcePath) return
                const options = {
                  title: this.options.translate('Import Session package'),
                  properties: ['openFile'] as ['openFile'],
                  // Development bundles may not register .science with Launch Services.
                  ...(process.platform !== 'darwin' && {
                    filters: [{ name: 'Open-Science Session', extensions: ['science'] }]
                  })
                }
                const selected = await this.nativeDialog(
                  desktopFileInteraction().chooseFiles(options, callerId),
                  signal
                )
                if (selected.canceled || !selected.filePaths[0]) {
                  this.operations.cancel()
                  signal.throwIfAborted()
                }
                sourcePath = selected.filePaths[0]
                if (!isAbsolute(sourcePath) || extname(sourcePath).toLowerCase() !== '.science')
                  throw new Error('Invalid Session package path.')
              }
            )
            imported = true
            return result
          } finally {
            release?.()
            if (
              imported ||
              (signal.aborted &&
                !importFile?.recovery &&
                !this.operations.snapshot?.result?.recovery)
            )
              await (importFile?.onReleased ?? releaseSource)?.()
          }
        },
        target,
        () => Boolean(importFile?.recovery),
        useCase,
        undefined,
        options?.agent
      )
      .catch(async (error) => {
        if (!importFile) await releaseSource?.()
        if (
          operationSignal?.aborted &&
          !this.shutdown.signal.aborted &&
          !this.operations.snapshot?.result?.recovery &&
          !importFile?.recovery
        )
          return null
        throw error
      })
  }
}

import { create } from 'zustand'
import type { PanelRequest } from './workspace-tabs-store'
import { PACKAGE_MAX_FILE_BYTES, packageOperationActive } from '../../../shared/session-package'
import type {
  BrowserPackageTransfer,
  PackageOperationSnapshot
} from '../../../shared/session-package'
import {
  PACKAGE_INTRODUCTION_HTML_MAX_BYTES,
  type PackageAttachmentDraft,
  type PackageIntroductionFormat
} from '../../../shared/package-attachment'

export function createPackageAttachmentDraftSave<T>(
  write: (draft: T) => Promise<void>,
  onStateChange: (error?: { cause: unknown }) => void
): {
  enqueue: (draft: T, delayMs?: number) => void
  flush: () => Promise<boolean>
  discardPending: () => void
  isSaving: () => boolean
  hasUnsavedChanges: () => boolean
} {
  let pending: { draft: T } | undefined
  let running: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let failure: { cause: unknown } | undefined

  const queue = {
    enqueue(draft: T, delayMs = 0): void {
      pending = { draft }
      const delayed = timer !== undefined
      clearTimeout(timer)
      timer = undefined
      if (delayMs > 0) {
        timer = setTimeout(() => queue.enqueue(draft), delayMs)
        if (!running && !delayed) onStateChange(failure)
        return
      }
      if (running) return
      running = Promise.resolve().then(async () => {
        while (pending && timer === undefined) {
          const next = pending
          pending = undefined
          try {
            await write(next.draft)
            failure = undefined
          } catch (cause) {
            failure = { cause }
          }
        }
        running = undefined
        onStateChange(failure)
      })
      onStateChange()
    },
    async flush(): Promise<boolean> {
      while (pending || running) {
        if (pending) queue.enqueue(pending.draft)
        await running
      }
      return !failure
    },
    discardPending(): void {
      clearTimeout(timer)
      timer = undefined
      pending = undefined
    },
    isSaving: (): boolean => Boolean(running),
    hasUnsavedChanges: (): boolean => Boolean(pending || running || failure)
  }
  return queue
}

export type IntroductionSource = Pick<
  PackageAttachmentDraft,
  'introduction' | 'introductionPages' | 'folderUploads'
>
export class PackageIntroductionEditor {
  readonly sources: Partial<Record<PackageIntroductionFormat, IntroductionSource>> = {}
  readonly uploadedText = new Map<string, string>()
  readonly uploadedAssets = new Map<string, File>()
  readonly uploadedImages = new Map<string, File>()
  private confirmed?: { id: string; text: string }
  private measured?: { text: string; bytes: number }
  current?: PackageAttachmentDraft
  private failure?: { cause: unknown }
  private listeners?: {
    notify: (failure?: { cause: unknown }) => void
    saved: (draft: PackageAttachmentDraft) => void
  }

  constructor(readonly operationId: string) {}

  subscribe(listeners: NonNullable<PackageIntroductionEditor['listeners']>): () => void {
    this.listeners = listeners
    if (this.queue.hasUnsavedChanges()) listeners.notify(this.failure)
    return () => {
      if (this.listeners === listeners) this.listeners = undefined
    }
  }

  remember(
    draft: PackageAttachmentDraft,
    format: PackageIntroductionFormat,
    restoredId?: string
  ): void {
    const { introduction, introductionPages, folderUploads } = draft
    const previous = this.sources[format]?.folderUploads
    if (previous && previous !== folderUploads) {
      const retained = new Set(folderUploads?.map((asset) => asset.pendingId))
      for (const { pendingId } of previous)
        if (!retained.has(pendingId)) this.uploadedAssets.delete(pendingId)
    }
    this.sources[format] = { introduction, introductionPages, folderUploads }
    this.current = draft
    if (restoredId && introduction) this.confirmed = { id: restoredId, text: introduction }
  }

  restore(saved: PackageAttachmentDraft, id?: string): PackageAttachmentDraft {
    if (saved.introductionFormat !== 'html') return saved
    const introduction = this.sources.html?.introduction
    if (
      this.bytes(introduction) > PACKAGE_INTRODUCTION_HTML_MAX_BYTES ||
      (saved.introduction === undefined && (!id || id === this.confirmed?.id))
    )
      return { ...saved, introduction }
    return saved
  }

  bytes(text?: string): number {
    if (!text) return 0
    if (this.measured?.text !== text)
      this.measured = { text, bytes: new TextEncoder().encode(text).length }
    return this.measured.bytes
  }

  oversized(draft: PackageAttachmentDraft): boolean {
    return (
      draft.introductionFormat === 'html' &&
      this.bytes(draft.introduction) > PACKAGE_INTRODUCTION_HTML_MAX_BYTES
    )
  }

  readonly queue = createPackageAttachmentDraftSave<PackageAttachmentDraft>(
    async (draft) => {
      const html = draft.introductionFormat === 'html'
      const oversized = this.oversized(draft)
      const text = html && !oversized ? draft.introduction : undefined
      const reuseHtmlDraftId = text && text === this.confirmed?.text ? this.confirmed.id : undefined
      // A lost reply may mean the owner already replaced the previous version.
      if (html) this.confirmed = undefined
      const result = await window.api.sessions.packageOperation({
        action: 'update-attachment-draft',
        operationId: this.operationId,
        ...(reuseHtmlDraftId && { reuseHtmlDraftId }),
        draft: reuseHtmlDraftId || oversized ? { ...draft, introduction: undefined } : draft
      })
      if (
        reuseHtmlDraftId &&
        (result?.id !== this.operationId || result.htmlDraftId !== reuseHtmlDraftId)
      )
        throw new Error('The HTML introduction changed. Save the draft again.')
      if (text && result?.id === this.operationId && result.htmlDraftId)
        this.confirmed = { id: result.htmlDraftId, text }
      this.listeners?.saved(draft)
    },
    (failure) => {
      this.failure = failure
      this.listeners?.notify(failure)
    }
  )
}

export const usePackageOperationStore = create<{
  operation: PackageOperationSnapshot | null
  pendingGuide?: {
    projectId: string
    sessionId: string
    isCurrent: () => boolean
    open: () => void
    collapseRequest?: PanelRequest
  }
  browserReceipt?: BrowserPackageTransfer
  errorKind?: 'fork'
  useCaseFailure?: string
  useCaseFailureMessage?: string
  useCaseSlug?: string
  importError?: string
  setImportError: (error: string | undefined) => void
  open: boolean
  dismissedId?: string
  dismiss: () => void
  excludedStorageKeys: string[] | null
  selectionPreset: 'full' | 'compact' | 'custom'
  threshold: string
  includePdfNotes: boolean
  includeResearchFilms: boolean
  introductionEditor?: PackageIntroductionEditor
  teamCaseDraft: { name: string; description: string } | null
  retryTeamCaseUpload: boolean
  setThreshold: (threshold: string) => void
  setIncludePdfNotes: (includePdfNotes: boolean) => void
  setIncludeResearchFilms: (includeResearchFilms: boolean) => void
  setTeamCaseDraft: (draft: { name: string; description: string } | null) => void
  receive: (operation: PackageOperationSnapshot | null) => void
  setOpen: (open: boolean) => void
}>((set) => ({
  operation: null,
  setImportError: (importError) => set({ importError }),
  open: false,
  excludedStorageKeys: null,
  selectionPreset: 'compact',
  threshold: '256',
  includePdfNotes: false,
  includeResearchFilms: false,
  teamCaseDraft: null,
  retryTeamCaseUpload: false,
  setThreshold: (threshold) => set({ threshold }),
  setIncludePdfNotes: (includePdfNotes) => set({ includePdfNotes }),
  setIncludeResearchFilms: (includeResearchFilms) => set({ includeResearchFilms }),
  setTeamCaseDraft: (teamCaseDraft) => set({ teamCaseDraft }),
  dismiss: () =>
    set((state) =>
      packageOperationActive(state.operation)
        ? {}
        : { open: false, dismissedId: state.operation?.id }
    ),
  receive: (operation) =>
    set((state) => {
      const same = operation?.id === state.operation?.id
      const introductionEditor =
        operation?.kind === 'export' && packageOperationActive(operation)
          ? state.introductionEditor?.operationId === operation.id
            ? state.introductionEditor
            : new PackageIntroductionEditor(operation.id)
          : undefined
      const newReceipt = operation?.browserTransfers?.findLast(
        (transfer) =>
          !state.operation?.browserTransfers?.some((previous) => previous.id === transfer.id)
      )
      // Retain the latest receipt result across tombstone expiry, until another operation owns UI.
      const finishedReceipt =
        state.browserReceipt &&
        !state.browserReceipt.cleanupPending &&
        ['cancelled', 'failed'].includes(state.browserReceipt.state)
          ? state.browserReceipt
          : undefined
      const browserReceipt = same
        ? (newReceipt ??
          operation?.browserTransfers?.find((t) => t.id === state.browserReceipt?.id) ??
          finishedReceipt)
        : operation?.browserReceiptOnly || !packageOperationActive(operation)
          ? newReceipt
          : undefined
      const retry =
        !state.dismissedId &&
        state.operation?.state === 'failed' &&
        operation?.kind === 'export' &&
        state.operation.kind === 'export' &&
        operation.session?.projectId === state.operation.session?.projectId &&
        operation.session?.sessionId === state.operation.session?.sessionId
      const draft = same || retry ? state.excludedStorageKeys : null
      const preset = same || retry ? state.selectionPreset : 'compact'
      const available =
        operation?.files &&
        new Set(
          operation.files.filter((file) => !file.requiredForEvidence).map((file) => file.storageKey)
        )
      return {
        operation,
        // Download metadata disappears at handoff; retain its card owner for this operation only.
        useCaseSlug: operation?.useCaseDownload?.slug ?? (same ? state.useCaseSlug : undefined),
        browserReceipt,
        dismissedId: same && !newReceipt ? state.dismissedId : undefined,
        excludedStorageKeys: operation?.files
          ? [
              ...new Set([
                ...(preset === 'compact'
                  ? operation.files
                      .filter((file) => !file.requiredForEvidence)
                      .map((file) => file.storageKey)
                  : (draft ?? []).filter((key) => available!.has(key))),
                ...operation.files
                  .filter(
                    (file) => !file.requiredForEvidence && file.sizeBytes > PACKAGE_MAX_FILE_BYTES
                  )
                  .map((file) => file.storageKey)
              ])
            ]
          : draft,
        selectionPreset:
          preset === 'compact' &&
          operation?.files?.some((file) => file.source === 'literature' && file.requiredForEvidence)
            ? 'custom'
            : operation?.files?.some((file) => file.sizeBytes > PACKAGE_MAX_FILE_BYTES) &&
                preset === 'full'
              ? 'custom'
              : preset,
        threshold: same || retry ? state.threshold : '256',
        includePdfNotes: same && state.includePdfNotes,
        includeResearchFilms: same && state.includeResearchFilms,
        introductionEditor,
        teamCaseDraft:
          operation?.state === 'succeeded' || operation?.state === 'cancelled'
            ? null
            : same || retry
              ? state.teamCaseDraft
              : null,
        retryTeamCaseUpload:
          retry && state.operation?.exportDestination === 'org-case'
            ? true
            : same
              ? state.retryTeamCaseUpload
              : false,
        open: operation?.useCaseDownload
          ? same && state.open
          : state.operation?.useCaseDownload &&
              !operation?.useCaseDownload &&
              operation?.state === 'running'
            ? true
            : newReceipt
              ? true
              : same && state.dismissedId === operation?.id
                ? false
                : (same &&
                      operation?.presentationRevision !== state.operation?.presentationRevision) ||
                    (operation?.state === 'awaiting-selection' &&
                      (!same ||
                        state.operation?.state !== 'awaiting-selection' ||
                        operation.progress.phase !== state.operation.progress.phase)) ||
                    (!same && operation?.state === 'running')
                  ? true
                  : state.open
      }
    }),
  setOpen: (open) => set({ open })
}))

export { packageOperationActive } from '../../../shared/session-package'

export const sessionExportLocked = (
  operation: PackageOperationSnapshot | null,
  session: { id: string; projectId: string } | undefined
): boolean =>
  Boolean(
    session &&
    (operation?.kind === 'export' || operation?.kind === 'fork') &&
    operation.progress.phase !== 'cleaning' &&
    packageOperationActive(operation) &&
    operation.session?.sessionId === session.id &&
    operation.session.projectId === session.projectId
  )

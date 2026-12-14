import { create } from 'zustand'
import { PACKAGE_MAX_FILE_BYTES, packageOperationActive } from '../../../shared/session-package'
import type {
  BrowserPackageTransfer,
  PackageOperationSnapshot
} from '../../../shared/session-package'
import type {
  PackageAttachmentDraft,
  PackageIntroductionFormat
} from '../../../shared/package-attachment'

export type IntroductionSource = Pick<PackageAttachmentDraft, 'introduction' | 'introductionPages'>
export type PackageIntroductionEditorMemory = {
  sources: Partial<Record<PackageIntroductionFormat, IntroductionSource>>
  oversizedHtml?: string
  uploadedText: Map<string, string>
  uploadedImages: Map<string, File>
}

export function createPackageIntroductionEditorMemory(): PackageIntroductionEditorMemory {
  return { sources: {}, uploadedText: new Map(), uploadedImages: new Map() }
}

export const usePackageOperationStore = create<{
  operation: PackageOperationSnapshot | null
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
  introductionEditor?: { operationId: string; memory: PackageIntroductionEditorMemory }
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
            : { operationId: operation.id, memory: createPackageIntroductionEditorMemory() }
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

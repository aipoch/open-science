import { pdfDraftScope } from '@/stores/workspace-tabs-store'
import type { ProviderValidationSnapshot } from '@/lib/provider-validation-snapshot'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'
import { useTranslation } from 'react-i18next'
import type { ClassifiedFailure } from '../../../../shared/failure/contract'
import { VISION_MODEL_NOT_CONFIGURED_MESSAGE } from '../../../../shared/failure/messages'
import { annotationValidationMessage } from './annotations/annotation-validation-message'
import { replayAnnotationTarget } from '../../../../shared/replay-reference'
import type { ComposerSendSnapshot, ComposerSessionContext } from './composer-contract'
import {
  availableDraftAnnotations,
  batchComposerDraftWrites,
  composerDraftStorageFailed,
  readComposerDraft,
  registerComposerDraftWriter,
  removeComposerDrafts,
  subscribeDraftSourceDeletion,
  writeComposerDraft
} from './composer-draft-storage'
import { discussionDraftAnnotations } from './discussion-send-context'
export { type ComposerSendSnapshot } from './composer-contract'
export { useWorkspaceComposerController, type WorkspaceComposerController }

import { buildCustomizePrefillDoc } from '@/lib/customize-chat'
import type { CustomizePrefillIntent, WslSupportPrefillIntent } from '@/stores/navigation-store'
import {
  pendingPdfContextBindingId,
  pendingPdfContextSelections,
  pdfReadingPositionKey,
  usePreviewWorkbenchStore
} from '@/stores/preview-workbench-store'
import type { Annotation } from '../../../../shared/annotation-contract'
import { validateAnnotations, type AnnotationValidationError } from '../../../../shared/annotations'
import type {
  SessionPdfBinding,
  SessionPdfContext,
  SessionPdfContextSource
} from '../../../../shared/session-pdf-contract'
import {
  isSessionSizeLimitError,
  MAX_SESSION_PDF_CONTEXTS
} from '../../../../shared/session-persistence'
import type { LiteratureReference } from '../../../../shared/session-message-contract'
import type { UploadedAttachment } from '../../../../shared/uploads'
import {
  pdfProseReadingSelectionsFromContext,
  type PdfProseReadingSelection,
  type PdfReadingPositionSource
} from '../../../../shared/session-pdf-context'
import type { PdfProseRegion } from '../../../../shared/pdf-text'

import type { ComposerDraft, ComposerPdfProseReadingRestore } from './composer-contract'
import type { ComposerUploadTransfer } from './composer-upload-transfer'
import {
  appendLiteratureMentions,
  docIsEmpty,
  docToPdfContextSources,
  docToText,
  emptyDoc,
  MAX_COMPOSER_ARTIFACT_MENTIONS,
  type ComposerCaretPosition,
  type ComposerDoc,
  type ComposerPastedTextStage
} from './composer/composer-doc'
import { normalizeHistorySkills, type ComposerHistoryEntry } from './composer/composer-history'
import {
  createPreviewFileItemFromPdfContext,
  createPreviewFileItemFromUpload
} from './preview-file-item'
import { getPreviewFormatForFile } from './preview-support'
import { useWorkspaceComposerDrafts } from './workspace-composer-drafts'
import {
  useWorkspaceComposerUploadController,
  type ComposerUploadApi
} from './workspace-composer-upload-controller'

type ComposerHistoryNavigation = {
  entries: ComposerHistoryEntry[]
  cursorId: string
  scratch: ComposerDoc
}

type ComposerReadingContextBinding =
  SessionPdfBinding | { bindingId: string; name: string; draftSelection: true }

type ComposerAdmissionProjection = {
  draftKey: string
  projectId: string
  version: number
  messageId?: string
  annotations: Annotation[]
  readingBindings: ComposerReadingContextBinding[]
  automaticAttachments: { id: string; name: string }[]
}

// Session binding replaces the pending ID; the submitted prompt stays on the active branch.
const admissionMatchesSession = (
  projection: ComposerAdmissionProjection,
  session: ComposerSessionContext | undefined
): boolean =>
  session?.projectId === projection.projectId &&
  projection.messageId !== undefined &&
  (session.messages?.some((message) => message.id === projection.messageId) ?? false)

// Binding publishes the prepared prompt, including its PDF snapshot. An empty snapshot is
// authoritative too: single-page uploads remain attachments rather than Reading bindings.
const admissionHasNoLinkedPdfs = (
  projection: ComposerAdmissionProjection,
  session: ComposerSessionContext | undefined
): boolean => {
  if (!admissionMatchesSession(projection, session) || session?.isPending !== false) return false
  const prompt = session.messages?.find((message) => message.id === projection.messageId)
  return Boolean(prompt && (prompt.pdfContext?.bindings.length ?? 0) === 0)
}

type ReadingMutationRuntime = {
  revision: number
  pdfContext?: SessionPdfContext
}

const pdfContextSourceKey = ({ sourceKind, sourceVersionId }: SessionPdfContextSource): string =>
  `${sourceKind}:${sourceVersionId}`

type PdfProseReadingSource = { bindingId: string; source: PdfReadingPositionSource }

const pdfProseSourceKey = (source: PdfReadingPositionSource): string =>
  'attachmentId' in source ? `staged:${source.attachmentId}` : pdfContextSourceKey(source)

// The preview store is the sole active policy. Restored drafts are projected into it before
// capture, while immutable source identities keep fresh binding IDs and other PDFs separate.
const capturePdfProseReadingSelections = (
  sources: readonly PdfProseReadingSource[],
  configured: Readonly<Record<string, readonly PdfProseRegion[]>>
): PdfProseReadingSelection[] => {
  const included = new Set<string>()
  return sources.flatMap(({ bindingId, source }) => {
    const key = pdfProseSourceKey(source)
    if (included.has(key)) return []
    included.add(key)
    return Object.hasOwn(configured, bindingId)
      ? [
          {
            source: { ...source },
            proseRegions: configured[bindingId].map((region) => ({ ...region }))
          }
        ]
      : []
  })
}

const draftPdfProseReadingSources = (
  draft: Pick<ComposerDraft, 'doc' | 'attachments'>
): PdfProseReadingSource[] => [
  ...draft.attachments.map(({ id, versionId }) => ({
    bindingId: `staged:${id}`,
    source: versionId
      ? { sourceKind: 'upload-version' as const, sourceFileId: id, sourceVersionId: versionId }
      : { attachmentId: id }
  })),
  ...docToPdfContextSources(draft.doc).map((source) => ({
    bindingId: `version:${pdfContextSourceKey(source)}`,
    source
  }))
]

const projectRestoredPdfProseReading = (
  restored: ComposerPdfProseReadingRestore | undefined,
  scope: string,
  sources: readonly PdfProseReadingSource[]
): ComposerPdfProseReadingRestore | undefined => {
  if (!restored || (restored.scope && restored.scope !== scope)) return undefined
  const preview = usePreviewWorkbenchStore.getState()
  if (preview.pdfProseRegionsScope !== scope) return restored
  for (const selection of restored.selections ?? []) {
    // Current durable bindings precede draft aliases: project one policy per immutable PDF.
    const target = sources.find(
      ({ source }) =>
        pdfProseSourceKey(selection.source) === pdfProseSourceKey(source) &&
        ('attachmentId' in selection.source ||
          'attachmentId' in source ||
          !selection.source.sourceFileId ||
          !source.sourceFileId ||
          selection.source.sourceFileId === source.sourceFileId)
    )
    if (target) preview.setPdfProseRegions(target.bindingId, selection.proseRegions)
  }
  // No hidden send override survives projection; this scope marker only enables parking.
  return { scope }
}

const restorePdfProseReading = (
  snapshot: ComposerSendSnapshot,
  scope: string | undefined
): ComposerPdfProseReadingRestore => {
  const finalizedSource = (source: PdfReadingPositionSource): PdfReadingPositionSource => {
    if (!('attachmentId' in source)) return source
    const attachment = snapshot.attachments.find(({ id }) => id === source.attachmentId)
    return attachment?.versionId
      ? {
          sourceKind: 'upload-version',
          sourceFileId: attachment.id,
          sourceVersionId: attachment.versionId
        }
      : source
  }
  const selections = new Map(
    (
      snapshot.pdfProseReadingSelections ??
      pdfProseReadingSelectionsFromContext(snapshot.pdfContext)
    ).map((selection) => {
      const source = finalizedSource(selection.source)
      return [pdfProseSourceKey(source), { ...selection, source }] as const
    })
  )
  // Native extraction is a captured policy too; a later live area must not silently replace it.
  for (const source of [
    ...(snapshot.pdfContext?.bindings ?? []),
    ...(snapshot.pendingPdfContextVersions ?? []),
    ...(snapshot.pendingPdfContextAttachmentIds ?? []).map((attachmentId) => ({ attachmentId }))
  ]) {
    const finalized = finalizedSource(source)
    const key = pdfProseSourceKey(finalized)
    if (!selections.has(key)) selections.set(key, { source: finalized, proseRegions: [] })
  }
  return {
    scope,
    selections: [...selections.values()].map(({ source, proseRegions }) => ({
      source: { ...source },
      proseRegions: proseRegions.map((region) => ({ ...region }))
    }))
  }
}

const samePdfContextSources = (
  left: readonly SessionPdfContextSource[],
  right: readonly SessionPdfContextSource[]
): boolean =>
  left.length === right.length &&
  left.every((source, index) => pdfContextSourceKey(source) === pdfContextSourceKey(right[index]))

type WorkspaceComposerControllerInput = {
  drivesPreview?: boolean
  currentDraftKey: string
  newConversationDraftKey: string
  activeProjectId: string | undefined
  pendingCustomizePrefill: CustomizePrefillIntent | undefined
  pendingWslSupportPrefill?: WslSupportPrefillIntent | undefined
  onCustomizePrefillApplied: () => void
  onWslSupportPrefillApplied?: () => void
  historyEntries: ComposerHistoryEntry[]
  activeSession: ComposerSessionContext | undefined
  historyPolicy: {
    catalogSkillIds: ReadonlySet<string>
    allowedSkillIds: ReadonlySet<string> | undefined
    skillCatalogReady: boolean
    refreshSkillCatalog: boolean
    specialistCatalogReady: boolean
    specialistId: string | undefined
    loadSkills: () => Promise<unknown>
    loadSpecialists: () => Promise<unknown>
  }
  canStageAttachments: boolean
  supportsImageInput: boolean | undefined
  uploadReferencesEnabled?: boolean
  uploads: ComposerUploadApi
  onSessionSizeLimit?: (sessionId: string) => void
}

type WorkspaceComposerController = {
  view: {
    queuedEdit?: ComposerDraft['queuedEdit']
    doc: ComposerDoc
    subscribeDoc?: (listener: () => void) => () => void
    getDoc?: () => ComposerDoc
    annotations: Annotation[]
    attachments: UploadedAttachment[]
    transfers: ComposerUploadTransfer[]
    error: string | null
    attachmentNotice?: { title: string; description?: string }
    errorFailure?: ClassifiedFailure
    errorDetail?: string
    errorProviderValidations?: ProviderValidationSnapshot
    historyStatus: string
    isHistoryBrowsing: boolean
    isUploading: boolean
    isWslSetupDraft: boolean
    caretRequest: { key: number; position: ComposerCaretPosition } | undefined
    readingContext: {
      bindings: ComposerReadingContextBinding[]
      pendingBindingId: string | undefined
      isPending: boolean
      automaticAttachmentCount: number
      automaticAttachments: { id: string; name: string }[]
    }
  }
  actions: {
    cancelQueuedEdit?: () => void
    discardWslSetupDraft: () => boolean
    appendLiterature: (draftKey: string, references: readonly LiteratureReference[]) => boolean
    changeDoc: (doc: ComposerDoc, caret?: ComposerCaretPosition) => void
    addAnnotation: (annotation: Annotation) => AnnotationValidationError | undefined
    updateAnnotationNote: (id: string, note: string) => AnnotationValidationError | undefined
    removeAnnotation: (id: string) => void
    navigateHistory: (direction: 'previous' | 'next') => boolean
    stageFiles: (files: File[]) => void
    stagePastedText: (
      doc: ComposerDoc,
      node: ComposerPastedTextStage,
      caret?: ComposerCaretPosition
    ) => void
    cancelTransfer: (transfer: ComposerUploadTransfer) => void
    retryTransfer: (transfer: ComposerUploadTransfer) => void
    removeAttachment: (attachment: UploadedAttachment) => void
    restorePastedText: (pastedTextId: string) => void
    undo: (caret?: ComposerCaretPosition) => boolean
    redo: (caret?: ComposerCaretPosition) => boolean
    setError: (error: string | null) => void
    setPreviewError: (error: string | null) => void
    linkReadingContext: (source: SessionPdfContextSource) => Promise<void>
    openReadingContext: (bindingId: string) => void
    unlinkReadingContext: (bindingId: string) => void
    dismissAutomaticReading: () => void
  }
  lifecycle: {
    discussionDraftConflict: (projectId: string, sourceId: string) => boolean
    captureSend: (includeReadingContext?: boolean) => ComposerSendSnapshot
    consumePdfProseReading: (snapshot: ComposerSendSnapshot) => void
    preserveAdmissionContext: (snapshot: ComposerSendSnapshot) => void
    bindAdmissionContext: (
      snapshot: ComposerSendSnapshot,
      message: { sessionId: string; messageId: string }
    ) => void
    captureRevision: (doc: ComposerDoc, annotations: Annotation[]) => ComposerSendSnapshot
    clearDraft: (draftKey: string, expectedVersion?: number) => boolean
    restoreFailedSend: (
      snapshot: ComposerSendSnapshot,
      preserveOnConflict?: boolean,
      boundDraftKey?: string,
      reportConflict?: boolean
    ) => boolean
    discardSnapshot: (snapshot: ComposerSendSnapshot) => void
    hasUnfinishedTransfers: (draftKey: string) => boolean
    beginSessionDeletion: (draftKey: string) => boolean
    settleSessionDeletion: (draftKey: string, deleted: boolean) => void
  }
}

class SetupSessionTokenStore {
  private value: string | undefined
  private readonly listeners = new Set<() => void>()

  constructor(initialValue: string | undefined) {
    this.value = initialValue
  }

  readonly getSnapshot = (): string | undefined => this.value

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  set(token: string | undefined): void {
    if (this.value === token) return
    this.value = token
    this.listeners.forEach((listener) => listener())
  }
}

class ComposerDocStore {
  private value: ComposerDoc
  private readonly listeners = new Set<() => void>()

  constructor(initialValue: ComposerDoc) {
    this.value = initialValue
  }

  readonly getSnapshot = (): ComposerDoc => this.value

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  set(doc: ComposerDoc): void {
    if (this.value === doc) return
    this.value = doc
    this.listeners.forEach((listener) => listener())
  }
}

const docCoarseSnapshot = (doc: ComposerDoc): string => {
  let hasContent = false
  let hasTrimmedText = false
  let artifactCount = 0
  for (const node of doc.nodes) {
    if (node.type === 'text') {
      if (/\S/.test(node.text)) {
        hasContent = true
        hasTrimmedText = true
      }
      continue
    }
    hasContent = true
    if (node.type === 'slot') {
      if (/\S/.test(node.value || node.placeholder)) hasTrimmedText = true
      continue
    }
    if (node.type === 'pasted-text') continue
    hasTrimmedText = true
    if (
      node.type === 'artifact' ||
      node.type === 'literature' ||
      node.type === 'literature-scope'
    ) {
      artifactCount += 1
    }
  }
  const flags =
    (hasContent ? 1 : 0) |
    (hasTrimmedText ? 2 : 0) |
    (artifactCount < MAX_COMPOSER_ARTIFACT_MENTIONS ? 4 : 0)
  if (artifactCount === 0) return String(flags)
  const pdfSources = docToPdfContextSources(doc).map(pdfContextSourceKey).join('|')
  return pdfSources ? `${flags}:${pdfSources}` : String(flags)
}

const COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS = 350

const blank = (): ComposerDraft => ({
  doc: emptyDoc,
  annotations: [],
  attachments: [],
  attachmentTransfers: [],
  automaticReadingEnabled: true
})

const useWorkspaceComposerController = ({
  drivesPreview = true,
  currentDraftKey,
  newConversationDraftKey,
  activeProjectId,
  pendingCustomizePrefill,
  pendingWslSupportPrefill,
  onCustomizePrefillApplied,
  onWslSupportPrefillApplied = () => undefined,
  historyEntries,
  activeSession,
  historyPolicy,
  canStageAttachments,
  supportsImageInput,
  uploadReferencesEnabled,
  uploads,
  onSessionSizeLimit
}: WorkspaceComposerControllerInput): WorkspaceComposerController => {
  const { t } = useTranslation()
  const pendingScope = pdfDraftScope(activeProjectId ?? '', currentDraftKey)
  const graph = activeSession?.conversationGraph
  const activeFrame = graph?.frames.find((frame) => frame.id === graph.activeFrameId)
  const pdfProseRegionsScope = JSON.stringify([
    activeProjectId,
    currentDraftKey,
    activeFrame?.id,
    activeFrame?.activeBranchId
  ])
  const pdfProseRegionsByBindingId = usePreviewWorkbenchStore((state) =>
    state.pdfProseRegionsScope === pdfProseRegionsScope
      ? state.pdfProseRegionsByBindingId
      : undefined
  )
  const capturedPdfProseRegions = useRef(
    new WeakMap<ComposerSendSnapshot, Record<string, readonly PdfProseRegion[]>>()
  )
  const retryMessage = t('Upload interrupted or unavailable. Remove it and select the file again.')
  const projectIdRef = useRef(activeProjectId ?? 'default-project')
  const {
    draftsRef,
    versionsRef,
    deletedDraftKeysRef,
    clearDraftRef,
    restoreFailedSendRef,
    dictation
  } = useWorkspaceComposerDrafts()
  // Read the parked memory snapshot once at mount; subsequent edits use live controller state.
  const [initialDraft] = useState(
    // eslint-disable-next-line react-hooks/refs
    () =>
      draftsRef.current[currentDraftKey] ??
      readComposerDraft(activeProjectId ?? 'default-project', currentDraftKey, retryMessage) ??
      blank()
  )
  const [queuedEdit, setQueuedEdit] = useState(initialDraft.queuedEdit)
  const queuedEditRef = useRef<ComposerDraft['queuedEdit']>(initialDraft.queuedEdit)
  const retrySessionOwnerRef = useRef(initialDraft.retrySessionOwner)
  const setupSessionTokenRef = useRef(initialDraft.setupSessionToken)
  const setupSessionTokenStore = useMemo(
    () => new SetupSessionTokenStore(initialDraft.setupSessionToken),
    [initialDraft.setupSessionToken]
  )
  const setupSessionToken = useSyncExternalStore(
    setupSessionTokenStore.subscribe,
    setupSessionTokenStore.getSnapshot,
    setupSessionTokenStore.getSnapshot
  )
  const setActiveSetupSessionToken = useCallback(
    (token: string | undefined): void => {
      setupSessionTokenRef.current = token
      setupSessionTokenStore.set(token)
    },
    [setupSessionTokenStore]
  )
  const setActiveQueuedEdit = useCallback((intent: ComposerDraft['queuedEdit']): void => {
    queuedEditRef.current = intent
    setQueuedEdit(intent)
  }, [])
  const [docStore] = useState(() => new ComposerDocStore(initialDraft.doc))
  const coarseDocSnapshot = useSyncExternalStore(
    docStore.subscribe,
    () => docCoarseSnapshot(docStore.getSnapshot()),
    () => docCoarseSnapshot(docStore.getSnapshot())
  )
  const [annotations, setAnnotations] = useState<Annotation[]>(() =>
    availableDraftAnnotations(initialDraft.annotations)
  )
  const [historyBrowsingKey, setHistoryBrowsingKey] = useState<string>()
  const [historyStatus, setHistoryStatus] = useState('')
  const historyBrowsingKeyRef = useRef<string | undefined>(undefined)
  const historyStatusRef = useRef('')
  useLayoutEffect(() => {
    historyBrowsingKeyRef.current = historyBrowsingKey
    historyStatusRef.current = historyStatus
  }, [historyBrowsingKey, historyStatus])
  const [skillCatalogReady, setSkillCatalogReady] = useState(historyPolicy.skillCatalogReady)
  const appliedConversationPrefillRef = useRef<{
    kind: 'customize' | 'wsl-support'
    projectId: string
    requestId: number
  }>(undefined)
  const [caretRequest, setCaretRequest] = useState<{
    key: number
    position: ComposerCaretPosition
  }>()
  const draftProjectsRef = useRef<Record<string, string>>({
    [currentDraftKey]: activeProjectId ?? 'default-project'
  })
  const activeDraftKeyRef = useRef(currentDraftKey)
  const restoredPdfProseReadingRef = useRef(initialDraft.restoredPdfProseReading)
  const pdfProseRegionsScopeRef = useRef(pdfProseRegionsScope)
  const pdfProseReadingSourcesRef = useRef<readonly PdfProseReadingSource[]>([])
  useLayoutEffect(() => {
    pdfProseRegionsScopeRef.current = pdfProseRegionsScope
    const restored = restoredPdfProseReadingRef.current
    if (
      activeDraftKeyRef.current === currentDraftKey &&
      restored &&
      restored.scope &&
      restored.scope !== pdfProseRegionsScope
    )
      restoredPdfProseReadingRef.current = undefined
    if (drivesPreview)
      usePreviewWorkbenchStore.getState().setPdfProseRegionsScope(pdfProseRegionsScope)
    return () => {
      const preview = usePreviewWorkbenchStore.getState()
      if (
        activeDraftKeyRef.current !== currentDraftKey ||
        restoredPdfProseReadingRef.current?.scope !== pdfProseRegionsScope ||
        preview.pdfProseRegionsScope !== pdfProseRegionsScope
      )
        return
      restoredPdfProseReadingRef.current = {
        scope: pdfProseRegionsScope,
        selections: capturePdfProseReadingSelections(
          pdfProseReadingSourcesRef.current,
          preview.pdfProseRegionsByBindingId
        )
      }
    }
  }, [currentDraftKey, drivesPreview, pdfProseRegionsScope])
  const docRef = useRef(initialDraft.doc)
  const annotationsRef = useRef(annotations)
  const [automaticReadingEnabled, setAutomaticReadingEnabled] = useState(
    initialDraft.automaticReadingEnabled
  )
  const automaticReadingEnabledRef = useRef(initialDraft.automaticReadingEnabled)
  const historyRef = useRef<Record<string, ComposerHistoryNavigation>>({})
  const caretRequestKeyRef = useRef(0)
  const [admissionProjection, setAdmissionProjection] = useState<
    ComposerAdmissionProjection | undefined
  >(undefined)
  const admissionProjectionRef = useRef<ComposerAdmissionProjection | undefined>(undefined)
  const clearAdmissionProjection = useCallback((): void => {
    admissionProjectionRef.current = undefined
    setAdmissionProjection(undefined)
  }, [])
  const setAdmissionProjectionState = useCallback(
    (projection: ComposerAdmissionProjection): void => {
      admissionProjectionRef.current = projection
      setAdmissionProjection(projection)
    },
    []
  )
  const durableReadingContext = activeSession?.runtimeContext?.pdfContext
  const durableReadingBindings = useMemo(
    () => durableReadingContext?.bindings ?? [],
    [durableReadingContext]
  )
  const durableReadingSources = useMemo(
    () =>
      durableReadingBindings.map(({ sourceKind, sourceFileId, sourceVersionId }) => ({
        sourceKind,
        sourceFileId,
        sourceVersionId
      })),
    [durableReadingBindings]
  )
  const readingContextSourcesRef = useRef<SessionPdfContextSource[]>(durableReadingSources)
  const restoreReadingContextSourcesRef = useRef<
    (sources: SessionPdfContextSource[]) => Promise<void>
  >(() => Promise.resolve())
  const restoreReadingContextSources = useCallback((sources: SessionPdfContextSource[]): void => {
    void restoreReadingContextSourcesRef.current(sources).catch(() => undefined)
  }, [])

  const setActiveDoc = useCallback(
    (next: ComposerDoc): void => {
      docRef.current = next
      docStore.set(next)
    },
    [docStore]
  )

  const setActiveAnnotations = useCallback((next: Annotation[]): void => {
    const retained = availableDraftAnnotations(next)
    annotationsRef.current = retained
    setAnnotations(retained)
  }, [])

  useLayoutEffect(
    () =>
      subscribeDraftSourceDeletion(() => {
        setActiveAnnotations(annotationsRef.current)
      }),
    [setActiveAnnotations]
  )

  const setActiveAutomaticReadingEnabled = useCallback((enabled: boolean): void => {
    automaticReadingEnabledRef.current = enabled
    setAutomaticReadingEnabled(enabled)
  }, [])

  const requestCaret = useCallback((position: ComposerCaretPosition): void => {
    caretRequestKeyRef.current += 1
    setCaretRequest({ key: caretRequestKeyRef.current, position })
  }, [])

  const persistDraftsRef = useRef<(options?: { onlyDirty?: boolean }) => void>(() => undefined)
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const dirtyDraftKeysRef = useRef(new Set<string>())
  const cancelScheduledPersist = useCallback((): void => {
    if (persistTimerRef.current !== undefined) {
      clearTimeout(persistTimerRef.current)
      persistTimerRef.current = undefined
    }
  }, [])
  const schedulePersistDraft = useCallback((draftKey = activeDraftKeyRef.current): void => {
    dirtyDraftKeysRef.current.add(draftKey)
    if (persistTimerRef.current !== undefined) clearTimeout(persistTimerRef.current)
    persistTimerRef.current = setTimeout(() => {
      persistTimerRef.current = undefined
      persistDraftsRef.current({ onlyDirty: true })
    }, COMPOSER_DRAFT_PERSIST_DEBOUNCE_MS)
  }, [])
  const markChanged = useCallback(
    (draftKey = activeDraftKeyRef.current): void => {
      versionsRef.current[draftKey] = (versionsRef.current[draftKey] ?? 0) + 1
      schedulePersistDraft(draftKey)
    },
    [schedulePersistDraft, versionsRef]
  )

  const clearHistory = useCallback((draftKey: string): void => {
    delete historyRef.current[draftKey]
    if (historyBrowsingKeyRef.current === draftKey) {
      historyBrowsingKeyRef.current = undefined
      setHistoryBrowsingKey(undefined)
    }
    if (activeDraftKeyRef.current === draftKey && historyStatusRef.current !== '') {
      historyStatusRef.current = ''
      setHistoryStatus('')
    }
  }, [])

  const uploadController = useWorkspaceComposerUploadController({
    attachmentTarget: activeSession,
    initialDraft,
    activeDraftKeyRef,
    docRef,
    annotationsRef,
    draftsRef,
    setActiveDoc,
    setActiveAnnotations,
    clearHistory,
    markChanged,
    schedulePersistDraft,
    requestCaret,
    canStageAttachments,
    supportsImageInput,
    uploadReferencesEnabled,
    uploads,
    readingContextSourcesRef,
    restoreReadingContextSources,
    automaticReadingEnabledRef,
    setActiveAutomaticReadingEnabled
  })
  const { attachments, transfers, error, errorDetail, errorProviderValidations, isUploading } =
    uploadController.view
  const {
    changeDoc,
    stageFiles,
    stagePastedText,
    cancelTransfer,
    retryTransfer,
    removeAttachment,
    restorePastedText,
    undo,
    redo,
    setError,
    setPreviewError,
    clearPastedTextUndo,
    clearUndo,
    captureUndo,
    beginUndoTransaction
  } = uploadController.actions
  const {
    captureDraftAttachments,
    activateDraftAttachments,
    clearPreviewError,
    clearActiveAttachments,
    setActiveAttachments,
    releaseHistoryResources,
    hasUnfinishedTransfers,
    beginSessionDeletion,
    settleSessionDeletion
  } = uploadController.lifecycle
  useLayoutEffect(() => {
    const drafts = draftsRef.current
    const deletedDraftKeys = deletedDraftKeysRef.current
    const history = historyRef.current
    const dirtyDraftKeys = dirtyDraftKeysRef.current
    const draftProjects = draftProjectsRef.current
    // Remove the parked copy: active attachments must have only their live owner.
    delete draftsRef.current[activeDraftKeyRef.current]
    return () => {
      cancelScheduledPersist()
      const draftKey = activeDraftKeyRef.current
      batchComposerDraftWrites(() => {
        if (!deletedDraftKeys.has(draftKey)) {
          drafts[draftKey] = {
            retrySessionOwner: retrySessionOwnerRef.current,
            restoredPdfProseReading: restoredPdfProseReadingRef.current,
            doc: history[draftKey]?.scratch ?? docRef.current,
            annotations: annotationsRef.current,
            ...captureDraftAttachments(),
            queuedEdit: queuedEditRef.current,
            automaticReadingEnabled: automaticReadingEnabledRef.current
          }
          writeComposerDraft(projectIdRef.current, draftKey, drafts[draftKey])
        }
        for (const dirtyKey of dirtyDraftKeys) {
          if (dirtyKey === draftKey || deletedDraftKeys.has(dirtyKey)) continue
          const dirtyDraft = drafts[dirtyKey]
          const dirtyProject = draftProjects[dirtyKey]
          if (dirtyDraft && dirtyProject) writeComposerDraft(dirtyProject, dirtyKey, dirtyDraft)
        }
      })
      dirtyDraftKeys.clear()
    }
  }, [cancelScheduledPersist, captureDraftAttachments, deletedDraftKeysRef, draftsRef])

  const errorRef = useRef<string | null>(null)
  useLayoutEffect(() => {
    errorRef.current = error
  }, [error])

  const persistDrafts = useCallback(
    (options?: { onlyDirty?: boolean }): void => {
      cancelScheduledPersist()
      const projectId = projectIdRef.current
      const key = activeDraftKeyRef.current
      const onlyDirty = options?.onlyDirty === true
      const dirty = dirtyDraftKeysRef.current
      batchComposerDraftWrites(() => {
        if ((!onlyDirty || dirty.has(key)) && !deletedDraftKeysRef.current.has(key)) {
          writeComposerDraft(projectId, key, {
            doc: historyRef.current[key]?.scratch ?? docRef.current,
            annotations: annotationsRef.current,
            ...captureDraftAttachments(),
            automaticReadingEnabled: automaticReadingEnabledRef.current
          })
        }
        // Parked drafts are saved at the route boundary; asynchronous upload completions need a flush too.
        for (const [draftKey, draft] of Object.entries(draftsRef.current)) {
          if (onlyDirty && !dirty.has(draftKey)) continue
          const draftProject = draftProjectsRef.current[draftKey]
          if (draftProject && !deletedDraftKeysRef.current.has(draftKey))
            writeComposerDraft(draftProject, draftKey, draft)
        }
      })
      dirty.clear()
      if (composerDraftStorageFailed()) {
        const message = t('Draft storage is unavailable. Copy your draft before leaving this page.')
        if (errorRef.current !== message) setError(message)
      }
    },
    [cancelScheduledPersist, captureDraftAttachments, deletedDraftKeysRef, draftsRef, setError, t]
  )
  useLayoutEffect(() => {
    persistDraftsRef.current = persistDrafts
  }, [persistDrafts])
  useEffect(() => {
    persistDraftsRef.current = persistDrafts
    const flushAll = (): void => persistDrafts()
    const unregister = registerComposerDraftWriter(flushAll)
    window.addEventListener('pagehide', flushAll)
    const beforeUnload = (event: BeforeUnloadEvent): void => {
      flushAll()
      if (composerDraftStorageFailed()) {
        event.preventDefault()
        event.returnValue = ''
      }
    }
    window.addEventListener('beforeunload', beforeUnload)
    return () => {
      cancelScheduledPersist()
      persistDraftsRef.current = (): void => undefined
      unregister()
      window.removeEventListener('pagehide', flushAll)
      window.removeEventListener('beforeunload', beforeUnload)
    }
  }, [cancelScheduledPersist, persistDrafts])

  const pendingPdfContextSelection = usePreviewWorkbenchStore((state) =>
    !activeSession && activeProjectId ? state.pendingPdfContextByProject[pendingScope] : undefined
  )
  const pendingReadingSelections = useMemo(
    () => pendingPdfContextSelections(pendingPdfContextSelection),
    [pendingPdfContextSelection]
  )
  const stagedReadingContexts = useMemo(
    () =>
      pendingReadingSelections.flatMap((selection) => {
        const attachment =
          selection.kind === 'staged-upload'
            ? attachments.find((entry) => entry.id === selection.attachmentId)
            : undefined
        return attachment ? [attachment] : []
      }),
    [attachments, pendingReadingSelections]
  )
  const automaticStagedReadingContexts = useMemo(
    () =>
      (!activeSession || durableReadingBindings.length > 0) &&
      !pendingPdfContextSelection &&
      transfers.length === 0 &&
      attachments.length >= 1 &&
      attachments.length <= MAX_SESSION_PDF_CONTEXTS - durableReadingBindings.length &&
      attachments.every(
        (attachment) =>
          getPreviewFormatForFile({ name: attachment.name, mimeType: attachment.mimeType }) ===
          'pdf'
      )
        ? attachments
        : [],
    [
      activeSession,
      attachments,
      durableReadingBindings.length,
      pendingPdfContextSelection,
      transfers.length
    ]
  )
  const previewItems = usePreviewWorkbenchStore((state) => state.items)
  const pendingReadingItems = useMemo(
    () =>
      pendingReadingSelections.flatMap((selection) => {
        const item = previewItems.find((candidate) => candidate.id === selection.previewItemId)
        const attachment =
          selection.kind === 'staged-upload'
            ? attachments.find((candidate) => candidate.id === selection.attachmentId)
            : undefined
        if (selection.kind === 'staged-upload' ? !attachment : item?.type !== 'file') return []
        return [
          { selection, item, name: attachment?.name ?? (item?.type === 'file' ? item.name : '') }
        ]
      }),
    [attachments, pendingReadingSelections, previewItems]
  )
  const readingContexts = useMemo<ComposerReadingContextBinding[]>(
    () =>
      durableReadingBindings.length > 0
        ? [...durableReadingBindings]
        : pendingReadingItems.map(({ selection, name }) => ({
            bindingId: pendingPdfContextBindingId(selection),
            name,
            draftSelection: true
          })),
    [durableReadingBindings, pendingReadingItems]
  )
  const activePreviewItemId = usePreviewWorkbenchStore((state) => state.activeItemId)
  const activeReadingBinding =
    durableReadingBindings.find(
      (binding) =>
        activeSession &&
        createPreviewFileItemFromPdfContext(binding, activeSession.projectId).id ===
          activePreviewItemId
    ) ?? durableReadingBindings[0]
  const activePendingReading = (
    pendingReadingItems.find(({ selection }) => selection.previewItemId === activePreviewItemId) ??
    pendingReadingItems[0]
  )?.selection
  useLayoutEffect(() => {
    pdfProseReadingSourcesRef.current = [
      ...durableReadingBindings.map((binding) => ({
        bindingId: binding.bindingId,
        source: binding
      })),
      ...pendingReadingSelections.flatMap((selection) =>
        selection.kind === 'version'
          ? [
              {
                bindingId: pendingPdfContextBindingId(selection),
                source: {
                  sourceKind: selection.sourceKind,
                  sourceFileId: selection.sourceFileId,
                  sourceVersionId: selection.sourceVersionId
                }
              }
            ]
          : []
      ),
      ...draftPdfProseReadingSources({ doc: docStore.getSnapshot(), attachments })
    ]
  }, [attachments, coarseDocSnapshot, docStore, durableReadingBindings, pendingReadingSelections])
  useLayoutEffect(() => {
    if (
      activeDraftKeyRef.current === currentDraftKey &&
      restoredPdfProseReadingRef.current?.selections
    )
      restoredPdfProseReadingRef.current = projectRestoredPdfProseReading(
        restoredPdfProseReadingRef.current,
        pdfProseRegionsScope,
        pdfProseReadingSourcesRef.current
      )
  }, [currentDraftKey, pdfProseRegionsScope])
  const readingPositionBindingId =
    activeReadingBinding?.bindingId ??
    (activePendingReading ? pendingPdfContextBindingId(activePendingReading) : undefined)
  const pdfReadingPosition = usePreviewWorkbenchStore((state) =>
    readingPositionBindingId
      ? state.pdfReadingPositionByBindingId[
          pdfReadingPositionKey(
            readingPositionBindingId,
            !activeReadingBinding && activePendingReading && pendingScope !== activeProjectId
              ? pendingScope
              : undefined
          )
        ]
      : undefined
  )

  // Mirror the active new-conversation draft's attachment ids so preview surfaces can tell
  // linkable staged uploads apart from stale ones (a preview tab can outlive its attachment).
  useEffect(() => {
    if (!drivesPreview) return
    usePreviewWorkbenchStore.setState({
      previewDraftScope: pendingScope,
      previewComposerKey: currentDraftKey
    })
    usePreviewWorkbenchStore
      .getState()
      .setDraftStagedUploadIds(activeSession ? [] : attachments.map((attachment) => attachment.id))
  }, [activeSession, attachments, drivesPreview, pendingScope, currentDraftKey])

  // A staged-upload draft selection only holds while its attachment is in the active draft: the
  // first send finalizes the binding through that attachment. If the attachment is gone (removed
  // from the draft, an earlier same-named intake), clear the selection rather than letting the
  // preview header read linked while neither the chip nor a send could honor it.
  useEffect(() => {
    if (!activeProjectId) return
    for (const selection of pendingReadingSelections) {
      if (
        selection.kind === 'staged-upload' &&
        !attachments.some(({ id }) => id === selection.attachmentId)
      ) {
        usePreviewWorkbenchStore.getState().clearPendingPdfContext(pendingScope, selection)
      }
    }
  }, [activeProjectId, pendingScope, attachments, pendingReadingSelections])
  const [pdfContextPendingBindingId, setPdfContextPendingBindingId] = useState<string>()
  const [isPdfContextPending, setIsPdfContextPending] = useState(false)
  const readingMutationRuntimeRef = useRef<
    | {
        sessionId: string
        projectId: string
        runtimeContext: ReadingMutationRuntime
      }
    | undefined
  >(undefined)
  const readingMutationPromiseRef = useRef<Promise<void> | undefined>(undefined)
  const readingMutationPromiseRuntimeRef =
    useRef<typeof readingMutationRuntimeRef.current>(undefined)
  useLayoutEffect(() => {
    const current = readingMutationRuntimeRef.current
    if (
      activeSession &&
      (current?.sessionId !== activeSession.id ||
        current?.projectId !== activeSession.projectId ||
        (!readingMutationPromiseRef.current &&
          (activeSession.runtimeContext?.revision ?? 0) >= current.runtimeContext.revision))
    ) {
      readingMutationRuntimeRef.current = {
        sessionId: activeSession.id,
        projectId: activeSession.projectId,
        runtimeContext: activeSession.runtimeContext ?? { revision: 0 }
      }
      readingContextSourcesRef.current = durableReadingSources
    } else if (!activeSession && current) {
      readingMutationRuntimeRef.current = undefined
      readingContextSourcesRef.current = []
    }
  }, [activeSession, durableReadingSources, readingContextSourcesRef])

  const reconcileReadingContextSources = useCallback(
    (requestedSources: SessionPdfContextSource[]): Promise<void> => {
      if (!activeSession) return Promise.resolve()
      const operationRuntime = readingMutationRuntimeRef.current
      if (!operationRuntime) return Promise.resolve()
      const uniqueSources = [
        ...new Map(requestedSources.map((source) => [pdfContextSourceKey(source), source])).values()
      ].slice(0, MAX_SESSION_PDF_CONTEXTS)
      readingContextSourcesRef.current = uniqueSources
      if (readingMutationPromiseRef.current) {
        const pending = readingMutationPromiseRef.current
        if (readingMutationPromiseRuntimeRef.current === operationRuntime) return pending
        return pending
          .catch(() => undefined)
          .then(() => {
            // Leaving the originating Project/Session invalidates this queued intent, even
            // if the user returns before the preceding IPC finishes.
            if (readingMutationRuntimeRef.current !== operationRuntime) return
            return restoreReadingContextSourcesRef.current(readingContextSourcesRef.current)
          })
      }
      const currentSources = (
        readingMutationRuntimeRef.current?.runtimeContext.pdfContext?.bindings ?? []
      ).map(({ sourceKind, sourceFileId, sourceVersionId }) => ({
        sourceKind,
        sourceFileId,
        sourceVersionId
      }))
      if (samePdfContextSources(uniqueSources, currentSources)) return Promise.resolve()

      const operationSessionId = activeSession.id
      const operationProjectId = activeSession.projectId
      setError(null)
      setIsPdfContextPending(true)
      const run = (async (): Promise<void> => {
        try {
          while (readingMutationRuntimeRef.current === operationRuntime) {
            const runtime = readingMutationRuntimeRef.current.runtimeContext
            const target = readingContextSourcesRef.current
            const targetKeys = new Set(target.map(pdfContextSourceKey))
            const currentBindings = runtime.pdfContext?.bindings ?? []
            const removed = currentBindings.find(
              (binding) => !targetKeys.has(pdfContextSourceKey(binding))
            )
            if (removed) {
              setPdfContextPendingBindingId(removed.bindingId)
              const nextRuntime = await window.api.sessions.unlinkPdfContext({
                projectId: operationProjectId,
                sessionId: operationSessionId,
                expectedRevision: runtime.revision,
                bindingId: removed.bindingId
              })
              if (readingMutationRuntimeRef.current !== operationRuntime) return
              readingMutationRuntimeRef.current.runtimeContext = nextRuntime
              usePreviewWorkbenchStore.getState().clearPdfReadingPosition(removed.bindingId)
              continue
            }

            const currentKeys = new Set(currentBindings.map(pdfContextSourceKey))
            const added = target.filter((source) => !currentKeys.has(pdfContextSourceKey(source)))
            if (added.length > 0) {
              const nextRuntime = await window.api.sessions.linkPdfContext({
                projectId: operationProjectId,
                sessionId: operationSessionId,
                expectedRevision: runtime.revision,
                sources: added
              })
              if (readingMutationRuntimeRef.current !== operationRuntime) return
              readingMutationRuntimeRef.current.runtimeContext = nextRuntime
              continue
            }
            break
          }
        } catch (error) {
          if (readingMutationRuntimeRef.current !== operationRuntime) throw error
          const currentBindings =
            readingMutationRuntimeRef.current?.runtimeContext.pdfContext?.bindings ?? []
          readingContextSourcesRef.current = currentBindings.map(
            ({ sourceKind, sourceFileId, sourceVersionId }) => ({
              sourceKind,
              sourceFileId,
              sourceVersionId
            })
          )
          setPreviewError(error instanceof Error ? error.message : String(error))
          if (isSessionSizeLimitError(error)) onSessionSizeLimit?.(operationSessionId)
          throw error
        }
      })()
      const tracked = run.finally(() => {
        if (readingMutationPromiseRef.current !== tracked) return
        readingMutationPromiseRef.current = undefined
        readingMutationPromiseRuntimeRef.current = undefined
        setPdfContextPendingBindingId(undefined)
        setIsPdfContextPending(false)
      })
      readingMutationPromiseRef.current = tracked
      readingMutationPromiseRuntimeRef.current = operationRuntime
      return tracked
    },
    [activeSession, onSessionSizeLimit, setError, setPreviewError]
  )
  useLayoutEffect(() => {
    restoreReadingContextSourcesRef.current = reconcileReadingContextSources
  }, [reconcileReadingContextSources])

  const beginReadingContextUndo = useCallback(() => {
    const draftKey = activeDraftKeyRef.current
    clearPastedTextUndo(draftKey)
    clearHistory(draftKey)
    markChanged(draftKey)
    return beginUndoTransaction(draftKey)
  }, [beginUndoTransaction, clearHistory, clearPastedTextUndo, markChanged])

  const linkReadingContext = useCallback(
    async (source: SessionPdfContextSource): Promise<void> => {
      if (!activeSession) return
      const current = readingContextSourcesRef.current
      if (
        current.some((candidate) => pdfContextSourceKey(candidate) === pdfContextSourceKey(source))
      )
        return
      const transaction =
        !readingMutationPromiseRef.current ||
        readingMutationPromiseRuntimeRef.current !== readingMutationRuntimeRef.current
          ? beginReadingContextUndo()
          : undefined
      try {
        await reconcileReadingContextSources([...current, source])
        transaction?.commit()
      } catch (error) {
        transaction?.rollback(readingContextSourcesRef.current)
        throw error
      }
    },
    [activeSession, beginReadingContextUndo, reconcileReadingContextSources]
  )
  const openReadingContext = useCallback(
    (bindingId: string): void => {
      const durableBinding = durableReadingBindings.find(
        (binding) => binding.bindingId === bindingId
      )
      if (durableBinding && activeSession) {
        usePreviewWorkbenchStore
          .getState()
          .upsertAndActivateItem(
            createPreviewFileItemFromPdfContext(durableBinding, activeSession.projectId)
          )
        return
      }
      const pending = pendingReadingItems.find(
        ({ selection }) => pendingPdfContextBindingId(selection) === bindingId
      )
      if (pending?.item && pending.selection.kind === 'version') {
        const preview = usePreviewWorkbenchStore.getState()
        preview.activateItem(pending.item.id)
        preview.openPanel()
        return
      }
      const staged =
        pending?.selection.kind === 'staged-upload'
          ? attachments.find(
              ({ id }) =>
                pending.selection.kind === 'staged-upload' && id === pending.selection.attachmentId
            )
          : undefined
      if (!staged || !activeProjectId) return
      usePreviewWorkbenchStore
        .getState()
        .upsertAndActivateItem(
          createPreviewFileItemFromUpload(staged, staged.sessionId, activeProjectId)
        )
    },
    [activeProjectId, activeSession, durableReadingBindings, attachments, pendingReadingItems]
  )
  const unlinkReadingContext = useCallback(
    (bindingId: string): void => {
      const pending = pendingReadingSelections.find(
        (selection) => pendingPdfContextBindingId(selection) === bindingId
      )
      if (pending && activeProjectId && !activeSession) {
        markChanged()
        usePreviewWorkbenchStore
          .getState()
          .clearPdfReadingPosition(
            pdfReadingPositionKey(
              bindingId,
              pendingScope !== activeProjectId ? pendingScope : undefined
            )
          )
        usePreviewWorkbenchStore.getState().clearPendingPdfContext(pendingScope, pending)
        return
      }
      const durableBinding = durableReadingBindings.find(
        (binding) => binding.bindingId === bindingId
      )
      if (!durableBinding || !activeSession) return
      const transaction =
        !readingMutationPromiseRef.current ||
        readingMutationPromiseRuntimeRef.current !== readingMutationRuntimeRef.current
          ? beginReadingContextUndo()
          : undefined
      void reconcileReadingContextSources(
        readingContextSourcesRef.current.filter(
          (source) => pdfContextSourceKey(source) !== pdfContextSourceKey(durableBinding)
        )
      ).then(
        () => transaction?.commit(),
        () => transaction?.rollback(readingContextSourcesRef.current)
      )
    },
    [
      activeProjectId,
      activeSession,
      beginReadingContextUndo,
      pendingScope,
      durableReadingBindings,
      pendingReadingSelections,
      reconcileReadingContextSources,
      markChanged
    ]
  )
  const dismissAutomaticReading = useCallback((): void => {
    if (!automaticReadingEnabledRef.current) return
    clearPastedTextUndo()
    clearHistory(activeDraftKeyRef.current)
    captureUndo()
    markChanged()
    setActiveAutomaticReadingEnabled(false)
  }, [
    captureUndo,
    clearHistory,
    clearPastedTextUndo,
    markChanged,
    setActiveAutomaticReadingEnabled
  ])

  const removeComposerAttachment = useCallback(
    (attachment: UploadedAttachment): void => {
      const pending = pendingReadingSelections.find(
        (selection) =>
          selection.kind === 'staged-upload' && selection.attachmentId === attachment.id
      )
      if (pending && activeProjectId) {
        usePreviewWorkbenchStore.getState().clearPendingPdfContext(pendingScope, pending)
      }
      removeAttachment(attachment)
    },
    [activeProjectId, pendingScope, pendingReadingSelections, removeAttachment]
  )

  useLayoutEffect(() => {
    annotationsRef.current = annotations
  }, [annotations])

  const { loadSkills, refreshSkillCatalog } = historyPolicy
  const ready = skillCatalogReady || historyPolicy.skillCatalogReady || !refreshSkillCatalog
  useEffect(() => {
    if (!refreshSkillCatalog) return
    let active = true
    void loadSkills()
      .then(() => {
        if (active) setSkillCatalogReady(true)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [loadSkills, refreshSkillCatalog])

  useLayoutEffect(() => {
    const previousDraftKey = activeDraftKeyRef.current
    if (currentDraftKey === previousDraftKey) return

    const outgoingHistory = historyRef.current[previousDraftKey]
    if (deletedDraftKeysRef.current.delete(previousDraftKey)) {
      delete draftsRef.current[previousDraftKey]
    } else {
      draftsRef.current[previousDraftKey] = {
        retrySessionOwner: retrySessionOwnerRef.current,
        restoredPdfProseReading: restoredPdfProseReadingRef.current,
        setupSessionToken: setupSessionTokenRef.current,
        doc: outgoingHistory?.scratch ?? docRef.current,
        annotations,
        attachments,
        attachmentTransfers: transfers,
        queuedEdit: queuedEditRef.current,
        automaticReadingEnabled: automaticReadingEnabledRef.current
      }
    }
    const outgoingDraft = draftsRef.current[previousDraftKey]
    cancelScheduledPersist()
    batchComposerDraftWrites(() => {
      if (outgoingDraft) writeComposerDraft(projectIdRef.current, previousDraftKey, outgoingDraft)
      for (const dirtyKey of dirtyDraftKeysRef.current) {
        if (dirtyKey === previousDraftKey || deletedDraftKeysRef.current.has(dirtyKey)) continue
        const dirtyDraft = draftsRef.current[dirtyKey]
        const dirtyProject = draftProjectsRef.current[dirtyKey]
        if (dirtyDraft && dirtyProject) writeComposerDraft(dirtyProject, dirtyKey, dirtyDraft)
      }
    })
    dirtyDraftKeysRef.current.clear()
    projectIdRef.current = activeProjectId ?? 'default-project'
    draftProjectsRef.current[currentDraftKey] = projectIdRef.current
    delete historyRef.current[previousDraftKey]
    setHistoryBrowsingKey(undefined)
    setHistoryStatus('')
    setCaretRequest(undefined)
    clearPreviewError()

    const nextDraft =
      draftsRef.current[currentDraftKey] ??
      readComposerDraft(activeProjectId ?? 'default-project', currentDraftKey, retryMessage) ??
      blank()
    setActiveDoc(nextDraft.doc)
    setActiveAnnotations(nextDraft.annotations)
    activateDraftAttachments(nextDraft)
    setActiveAutomaticReadingEnabled(nextDraft.automaticReadingEnabled)
    setActiveQueuedEdit(nextDraft.queuedEdit)
    restoredPdfProseReadingRef.current = projectRestoredPdfProseReading(
      nextDraft.restoredPdfProseReading,
      pdfProseRegionsScope,
      [...pdfProseReadingSourcesRef.current, ...draftPdfProseReadingSources(nextDraft)]
    )
    retrySessionOwnerRef.current = nextDraft.retrySessionOwner
    setActiveSetupSessionToken(nextDraft.setupSessionToken)
    activeDraftKeyRef.current = currentDraftKey
    delete draftsRef.current[currentDraftKey]
  }, [
    activeSession,
    activeProjectId,
    annotations,
    attachments,
    cancelScheduledPersist,
    currentDraftKey,
    pdfProseRegionsScope,
    deletedDraftKeysRef,
    draftsRef,
    setActiveAutomaticReadingEnabled,
    setActiveQueuedEdit,
    setActiveSetupSessionToken,
    activateDraftAttachments,
    setActiveAnnotations,
    setActiveDoc,
    clearPreviewError,
    transfers,
    retryMessage
  ])

  useLayoutEffect(() => {
    const projection = admissionProjectionRef.current
    if (!projection || !admissionMatchesSession(projection, activeSession)) return
    const readingReady =
      (projection.readingBindings.length === 0 && projection.automaticAttachments.length === 0) ||
      durableReadingBindings.length > 0 ||
      admissionHasNoLinkedPdfs(projection, activeSession)
    const discussionReady =
      projection.annotations.length === 0 ||
      (activeSession?.runtimeContext?.sessionContext?.bindings.length ?? 0) > 0
    if (readingReady && discussionReady) clearAdmissionProjection()
  }, [activeSession, clearAdmissionProjection, durableReadingBindings.length])

  // Save the outgoing draft and activate the target before applying its prefill.
  useLayoutEffect(() => {
    const pendingConversationPrefill = pendingWslSupportPrefill
      ? { ...pendingWslSupportPrefill, kind: 'wsl-support' as const }
      : pendingCustomizePrefill
        ? {
            ...pendingCustomizePrefill,
            kind: 'customize' as const,
            doc: buildCustomizePrefillDoc(pendingCustomizePrefill.goal)
          }
        : undefined
    const applied = appliedConversationPrefillRef.current
    if (
      !pendingConversationPrefill ||
      pendingConversationPrefill.projectId !== activeProjectId ||
      currentDraftKey !== newConversationDraftKey ||
      (applied?.kind === pendingConversationPrefill.kind &&
        applied.projectId === pendingConversationPrefill.projectId &&
        applied.requestId === pendingConversationPrefill.requestId)
    )
      return
    appliedConversationPrefillRef.current = pendingConversationPrefill
    clearHistory(currentDraftKey)
    clearPastedTextUndo(currentDraftKey)
    clearUndo(currentDraftKey)
    markChanged(currentDraftKey)
    retrySessionOwnerRef.current = undefined
    setActiveDoc(pendingConversationPrefill.doc)
    if (pendingConversationPrefill.kind === 'wsl-support') {
      setActiveSetupSessionToken(pendingConversationPrefill.setupSessionToken)
      onWslSupportPrefillApplied()
    } else {
      setActiveSetupSessionToken(undefined)
      onCustomizePrefillApplied()
    }
  }, [
    activeProjectId,
    clearHistory,
    clearPastedTextUndo,
    clearUndo,
    currentDraftKey,
    markChanged,
    newConversationDraftKey,
    onCustomizePrefillApplied,
    onWslSupportPrefillApplied,
    pendingCustomizePrefill,
    pendingWslSupportPrefill,
    setActiveDoc,
    setActiveSetupSessionToken
  ])

  const navigateHistory = useCallback(
    (direction: 'previous' | 'next'): boolean => {
      if (queuedEditRef.current || attachments.length > 0 || transfers.length > 0) return false

      let navigation = historyRef.current[currentDraftKey]
      const previousCursorId = navigation?.cursorId
      if (!navigation) {
        if (direction === 'next' || historyEntries.length === 0) return false
        navigation = {
          entries: historyEntries,
          cursorId: historyEntries[0].id,
          scratch: docRef.current
        }
        historyRef.current[currentDraftKey] = navigation
      } else {
        const cursor = navigation.entries.findIndex((entry) => entry.id === navigation.cursorId)
        if (cursor < 0) return false
        if (direction === 'next' && cursor === 0) {
          delete historyRef.current[currentDraftKey]
          markChanged(currentDraftKey)
          clearPastedTextUndo(currentDraftKey)
          clearUndo(currentDraftKey)
          setActiveDoc(navigation.scratch)
          setHistoryBrowsingKey(undefined)
          setHistoryStatus('Draft restored')
          return true
        }
        const nextCursor = direction === 'previous' ? cursor + 1 : cursor - 1
        if (nextCursor < 0 || nextCursor >= navigation.entries.length) return false
        navigation.cursorId = navigation.entries[nextCursor].id
      }

      const cursor = navigation.entries.findIndex((entry) => entry.id === navigation.cursorId)
      const entry = navigation.entries[cursor]
      if (!entry) return false
      if (
        entry.doc.nodes.some((node) => node.type === 'skill') &&
        (!ready ||
          (historyPolicy.specialistId !== undefined && !historyPolicy.specialistCatalogReady))
      ) {
        if (previousCursorId) navigation.cursorId = previousCursorId
        else delete historyRef.current[currentDraftKey]
        if (!ready) {
          void historyPolicy
            .loadSkills()
            .then(() => setSkillCatalogReady(true))
            .catch(() => undefined)
        }
        if (historyPolicy.specialistId !== undefined && !historyPolicy.specialistCatalogReady) {
          void historyPolicy.loadSpecialists()
        }
        setHistoryStatus('Prompt history is loading. Press Up Arrow again shortly.')
        return false
      }

      const normalized = normalizeHistorySkills(
        entry.doc,
        historyPolicy.catalogSkillIds,
        historyPolicy.allowedSkillIds
      )
      markChanged(currentDraftKey)
      clearPastedTextUndo(currentDraftKey)
      clearUndo(currentDraftKey)
      setActiveDoc(normalized.doc)
      setHistoryBrowsingKey(currentDraftKey)
      setHistoryStatus(
        `History item ${cursor + 1} of ${navigation.entries.length}${
          normalized.unavailableSkillNames.length > 0
            ? `. ${normalized.unavailableSkillNames.map((name) => `/${name}`).join(', ')} unavailable`
            : ''
        }`
      )
      return true
    },
    [
      attachments.length,
      currentDraftKey,
      historyEntries,
      historyPolicy,
      markChanged,
      ready,
      clearPastedTextUndo,
      clearUndo,
      setActiveDoc,
      transfers.length
    ]
  )

  useEffect(() => {
    if (
      historyBrowsingKey !== currentDraftKey ||
      !ready ||
      (historyPolicy.specialistId !== undefined && !historyPolicy.specialistCatalogReady)
    ) {
      return
    }
    const navigation = historyRef.current[currentDraftKey]
    const cursor = navigation?.entries.findIndex((entry) => entry.id === navigation.cursorId) ?? -1
    const entry = navigation?.entries[cursor]
    if (!navigation || !entry) return
    const normalized = normalizeHistorySkills(
      entry.doc,
      historyPolicy.catalogSkillIds,
      historyPolicy.allowedSkillIds
    )
    if (JSON.stringify(normalized.doc) !== JSON.stringify(docRef.current)) {
      markChanged(currentDraftKey)
      clearPastedTextUndo(currentDraftKey)
      clearUndo(currentDraftKey)
      setActiveDoc(normalized.doc)
    }
    setHistoryStatus(
      `History item ${cursor + 1} of ${navigation.entries.length}${
        normalized.unavailableSkillNames.length > 0
          ? `. ${normalized.unavailableSkillNames.map((name) => `/${name}`).join(', ')} unavailable`
          : ''
      }`
    )
  }, [
    clearPastedTextUndo,
    clearUndo,
    currentDraftKey,
    historyBrowsingKey,
    historyPolicy,
    markChanged,
    ready,
    setActiveDoc
  ])

  useEffect(() => {
    if (historyBrowsingKey !== currentDraftKey) return
    const navigation = historyRef.current[currentDraftKey]
    if (!navigation) return
    const visibleIds = new Set(historyEntries.map((entry) => entry.id))
    const sourcesStillVisible = navigation.entries.every((entry) => visibleIds.has(entry.id))
    if (
      sourcesStillVisible &&
      (!activeSession || navigation.entries.length === historyEntries.length)
    )
      return
    delete historyRef.current[currentDraftKey]
    markChanged(currentDraftKey)
    clearPastedTextUndo(currentDraftKey)
    clearUndo(currentDraftKey)
    setActiveDoc(navigation.scratch)
    setHistoryBrowsingKey(undefined)
    setHistoryStatus('Draft restored')
  }, [
    clearPastedTextUndo,
    clearUndo,
    currentDraftKey,
    activeSession,
    historyBrowsingKey,
    historyEntries,
    markChanged,
    setActiveDoc
  ])

  const captureSend = useCallback(
    (includeReadingContext = true): ComposerSendSnapshot => {
      clearPastedTextUndo()
      clearUndo()
      const pendingPdfContextAttachmentIds =
        stagedReadingContexts.length > 0
          ? [...stagedReadingContexts]
              .sort((left, right) =>
                activePendingReading?.kind === 'staged-upload'
                  ? Number(right.id === activePendingReading.attachmentId) -
                    Number(left.id === activePendingReading.attachmentId)
                  : 0
              )
              .map(({ id }) => id)
          : automaticReadingEnabledRef.current
            ? automaticStagedReadingContexts.map(({ id }) => id)
            : []
      const includedDurableBindings = includeReadingContext ? durableReadingBindings : []
      const occupied = new Set(
        includedDurableBindings.map(
          ({ sourceKind, sourceVersionId }) => `${sourceKind}:${sourceVersionId}`
        )
      )
      const candidates: SessionPdfContextSource[] = [
        ...(includeReadingContext
          ? [...pendingReadingSelections]
              .sort(
                (left, right) =>
                  Number(right === activePendingReading) - Number(left === activePendingReading)
              )
              .flatMap((selection) =>
                selection.kind === 'version'
                  ? [
                      {
                        sourceKind: selection.sourceKind,
                        sourceFileId: selection.sourceFileId,
                        sourceVersionId: selection.sourceVersionId
                      }
                    ]
                  : []
              )
          : []),
        ...(automaticReadingEnabledRef.current ? docToPdfContextSources(docRef.current) : [])
      ]
      const pendingPdfContextVersions = candidates
        .filter((source) => {
          const identity = `${source.sourceKind}:${source.sourceVersionId}`
          if (occupied.has(identity)) return false
          occupied.add(identity)
          return true
        })
        .slice(0, Math.max(0, MAX_SESSION_PDF_CONTEXTS - includedDurableBindings.length))
      const proseSources: PdfProseReadingSource[] = []
      for (const binding of includedDurableBindings) {
        proseSources.push({
          bindingId: binding.bindingId,
          source: {
            sourceKind: binding.sourceKind,
            sourceFileId: binding.sourceFileId,
            sourceVersionId: binding.sourceVersionId
          }
        })
      }
      if (includeReadingContext) {
        for (const attachmentId of pendingPdfContextAttachmentIds) {
          const attachment = attachments.find(({ id }) => id === attachmentId)
          if (
            attachment?.versionId &&
            includedDurableBindings.some(
              (binding) =>
                binding.sourceKind === 'upload-version' &&
                binding.sourceVersionId === attachment.versionId
            )
          )
            continue
          proseSources.push({ bindingId: `staged:${attachmentId}`, source: { attachmentId } })
        }
        for (const source of pendingPdfContextVersions)
          proseSources.push({ bindingId: `version:${pdfContextSourceKey(source)}`, source })
      }
      const pdfProseReadingSelections = capturePdfProseReadingSelections(
        proseSources,
        pdfProseRegionsByBindingId ?? {}
      )
      const turnAnnotations = discussionDraftAnnotations(
        includeReadingContext ? activeSession : undefined,
        annotationsRef.current
      )
      const draftVersion = versionsRef.current[activeDraftKeyRef.current] ?? 0
      const retry = retrySessionOwnerRef.current
      const retrySessionOwner =
        retry?.messageId && retry.draftVersion !== draftVersion
          ? { sessionId: retry.sessionId, projectId: retry.projectId }
          : retry
      const snapshot = {
        retrySessionOwner,
        setupSessionToken: setupSessionTokenRef.current,
        draftKey: activeDraftKeyRef.current,
        version: draftVersion,
        doc: docRef.current,
        annotations: [...turnAnnotations],
        attachments,
        queuedEdit: queuedEditRef.current,
        automaticReadingEnabled: automaticReadingEnabledRef.current,
        ...(proseSources.length ? { pdfProseRegionsScope } : {}),
        ...(pdfProseReadingSelections.length ? { pdfProseReadingSelections } : {}),
        ...(includeReadingContext && durableReadingContext
          ? {
              pdfContext: {
                ...durableReadingContext,
                ...(activeReadingBinding
                  ? { activeBindingId: activeReadingBinding.bindingId }
                  : {}),
                ...(activeReadingBinding && pdfReadingPosition
                  ? { readingPosition: pdfReadingPosition }
                  : {})
              }
            }
          : {}),
        ...(includeReadingContext && pdfReadingPosition
          ? {
              pdfReadingPosition,
              pdfReadingPositionSource: activeReadingBinding
                ? {
                    sourceKind: activeReadingBinding.sourceKind,
                    sourceVersionId: activeReadingBinding.sourceVersionId
                  }
                : activePendingReading?.kind === 'staged-upload'
                  ? { attachmentId: activePendingReading.attachmentId }
                  : activePendingReading
                    ? {
                        sourceKind: activePendingReading.sourceKind,
                        sourceVersionId: activePendingReading.sourceVersionId
                      }
                    : undefined
            }
          : {}),
        ...(pendingPdfContextAttachmentIds.length > 0 ? { pendingPdfContextAttachmentIds } : {}),
        ...(pendingPdfContextVersions.length > 0 ? { pendingPdfContextVersions } : {})
      }
      if (pdfProseReadingSelections.length && pdfProseRegionsByBindingId)
        capturedPdfProseRegions.current.set(snapshot, pdfProseRegionsByBindingId)
      return snapshot
    },
    [
      attachments,
      activeSession,
      activeReadingBinding,
      activePendingReading,
      automaticStagedReadingContexts,
      clearPastedTextUndo,
      clearUndo,
      durableReadingContext,
      pdfProseRegionsByBindingId,
      pdfProseRegionsScope,
      durableReadingBindings,
      pendingReadingSelections,
      pdfReadingPosition,
      stagedReadingContexts,
      versionsRef
    ]
  )
  const consumePdfProseReading = useCallback((snapshot: ComposerSendSnapshot): void => {
    if (!snapshot.pdfProseRegionsScope || !snapshot.pdfProseReadingSelections?.length) return
    const captured = capturedPdfProseRegions.current.get(snapshot)
    if (!captured) return
    capturedPdfProseRegions.current.delete(snapshot)
    usePreviewWorkbenchStore.setState((state) => {
      if (state.pdfProseRegionsScope !== snapshot.pdfProseRegionsScope) return state
      let remaining = state.pdfProseRegionsByBindingId
      for (const selection of snapshot.pdfProseReadingSelections ?? []) {
        const source = selection.source
        const bindingId =
          'attachmentId' in source
            ? `staged:${source.attachmentId}`
            : (snapshot.pdfContext?.bindings.find(
                (binding) => pdfProseSourceKey(binding) === pdfProseSourceKey(source)
              )?.bindingId ?? `version:${pdfProseSourceKey(source)}`)
        const current = remaining[bindingId]
        // The store replaces each array on edit, even for an identical redraw. Keep
        // this transient identity out of the immutable message and persisted draft.
        if (!current || current !== captured[bindingId]) continue
        if (remaining === state.pdfProseRegionsByBindingId) remaining = { ...remaining }
        delete remaining[bindingId]
      }
      return remaining === state.pdfProseRegionsByBindingId
        ? state
        : { pdfProseRegionsByBindingId: remaining }
    })
  }, [])
  const preserveAdmissionContext = useCallback(
    (snapshot: ComposerSendSnapshot): void => {
      const discussionAnnotations = snapshot.annotations.filter(replayAnnotationTarget)
      const automaticAttachments = automaticReadingEnabledRef.current
        ? automaticStagedReadingContexts.map((attachment) => ({
            id: attachment.id,
            name: attachment.originalName || attachment.name
          }))
        : []
      if (
        discussionAnnotations.length === 0 &&
        readingContexts.length === 0 &&
        automaticAttachments.length === 0
      )
        return
      setAdmissionProjectionState({
        draftKey: snapshot.draftKey,
        projectId: projectIdRef.current,
        version: snapshot.version,
        annotations: discussionAnnotations,
        readingBindings: [...readingContexts],
        automaticAttachments
      })
    },
    [automaticStagedReadingContexts, readingContexts, setAdmissionProjectionState]
  )
  const bindAdmissionContext = useCallback(
    (snapshot: ComposerSendSnapshot, message: { sessionId: string; messageId: string }): void => {
      const projection = admissionProjectionRef.current
      if (projection?.draftKey !== snapshot.draftKey || projection.version !== snapshot.version)
        return
      setAdmissionProjectionState({ ...projection, messageId: message.messageId })
    },
    [setAdmissionProjectionState]
  )
  useLayoutEffect(() => {
    const consumeParkedUndo = (): void => {
      if (activeDraftKeyRef.current !== currentDraftKey) return
      const activeDoc = docRef.current
      const undo = dictation.parkedUndo.get(activeDoc)
      if (!undo) return
      dictation.parkedUndo.delete(activeDoc)
      captureUndo(currentDraftKey, undo.caret, undo.before)
      clearPastedTextUndo(currentDraftKey)
    }
    consumeParkedUndo()
    return docStore.subscribe(consumeParkedUndo)
  }, [currentDraftKey, docStore, dictation, captureUndo, clearPastedTextUndo])

  const clearDraftHere = useCallback(
    (draftKey: string, expectedVersion?: number): boolean => {
      const currentVersion = versionsRef.current[draftKey] ?? 0
      if (expectedVersion !== undefined && currentVersion !== expectedVersion) return false
      dictation.reset(draftKey)
      clearHistory(draftKey)
      clearPastedTextUndo(draftKey)
      clearUndo(draftKey)
      delete draftsRef.current[draftKey]
      writeComposerDraft(
        draftProjectsRef.current[draftKey] ?? projectIdRef.current,
        draftKey,
        blank()
      )
      dirtyDraftKeysRef.current.delete(draftKey)
      if (dirtyDraftKeysRef.current.size === 0) cancelScheduledPersist()
      if (activeDraftKeyRef.current !== draftKey) return true
      retrySessionOwnerRef.current = undefined
      restoredPdfProseReadingRef.current = undefined
      setActiveSetupSessionToken(undefined)
      setActiveDoc(emptyDoc)
      setActiveQueuedEdit(undefined)
      setActiveAnnotations([])
      clearActiveAttachments()
      setActiveAutomaticReadingEnabled(true)
      setError(null)
      return true
    },
    [
      cancelScheduledPersist,
      draftsRef,
      versionsRef,
      dictation,
      clearActiveAttachments,
      clearHistory,
      clearPastedTextUndo,
      clearUndo,
      setActiveAnnotations,
      setActiveDoc,
      setActiveAutomaticReadingEnabled,
      setActiveQueuedEdit,
      setActiveSetupSessionToken,
      setError
    ]
  )
  useLayoutEffect(() => {
    clearDraftRef.current = clearDraftHere
    return () => {
      if (clearDraftRef.current === clearDraftHere) clearDraftRef.current = undefined
    }
  }, [clearDraftRef, clearDraftHere])
  const clearDraft = useCallback<WorkspaceComposerController['lifecycle']['clearDraft']>(
    (...args) => (clearDraftRef.current ?? clearDraftHere)(...args),
    [clearDraftRef, clearDraftHere]
  )
  const reportNewerDraftKept = useCallback(
    (snapshot: ComposerSendSnapshot): void => {
      setError(
        t(
          'Sending failed. Your newer draft was kept. Copy the earlier draft from the details below.'
        ),
        [
          docToText(snapshot.doc),
          ...snapshot.annotations.map((annotation) => JSON.stringify(annotation)),
          ...snapshot.attachments.map((attachment) => attachment.originalName || attachment.name)
        ].join('\n')
      )
      releaseHistoryResources([{ attachments: snapshot.attachments, attachmentTransfers: [] }])
    },
    [releaseHistoryResources, setError, t]
  )
  const restoreFailedSendHere = useCallback(
    (
      snapshot: ComposerSendSnapshot,
      preserveOnConflict = false,
      boundDraftKey?: string,
      reportConflict = false
    ): boolean => {
      const projection = admissionProjectionRef.current
      if (projection?.draftKey === snapshot.draftKey && projection.version === snapshot.version)
        clearAdmissionProjection()
      const draftKey = boundDraftKey ?? snapshot.draftKey
      const active =
        restoreFailedSendRef.current !== undefined && activeDraftKeyRef.current === draftKey
      const retryOwnerForDraft = (key: string): ComposerDraft['retrySessionOwner'] =>
        snapshot.retrySessionOwner?.messageId
          ? { ...snapshot.retrySessionOwner, draftVersion: versionsRef.current[key] ?? 0 }
          : snapshot.retrySessionOwner
      const restoredReadingForDraft = (key: string): ComposerPdfProseReadingRestore => {
        const scope =
          key !== snapshot.draftKey
            ? activeDraftKeyRef.current === key
              ? pdfProseRegionsScopeRef.current
              : undefined
            : (snapshot.pdfProseRegionsScope ??
              (activeDraftKeyRef.current === key ? pdfProseRegionsScopeRef.current : undefined))
        return restorePdfProseReading(snapshot, scope)
      }
      if (deletedDraftKeysRef.current.has(draftKey)) {
        if (!preserveOnConflict)
          releaseHistoryResources([{ attachments: snapshot.attachments, attachmentTransfers: [] }])
        return false
      }
      // Read live draft content: callers may hold this callback from submit time, before the
      // composer was cleared.
      const liveDraft = captureDraftAttachments()
      const hasNewAttachments = (attachments: UploadedAttachment[]): boolean =>
        attachments.some(
          ({ id }) =>
            !snapshot.retrySessionOwner?.messageId ||
            !snapshot.attachments.some((attachment) => attachment.id === id)
        )
      const activeDraftConflicts =
        !docIsEmpty(docRef.current) ||
        annotationsRef.current.length > 0 ||
        hasNewAttachments(liveDraft.attachments) ||
        liveDraft.attachmentTransfers.length > 0 ||
        Boolean(queuedEditRef.current)
      if (preserveOnConflict && (!active || activeDraftConflicts)) {
        const retainIfEmpty = (key: string): void => {
          const previous = draftsRef.current[key]
          if (
            !previous ||
            (docIsEmpty(previous.doc) &&
              !previous.annotations.length &&
              !hasNewAttachments(previous.attachments) &&
              !previous.attachmentTransfers.length &&
              !previous.queuedEdit)
          ) {
            markChanged(key)
            draftsRef.current[key] = {
              retrySessionOwner: retryOwnerForDraft(key),
              restoredPdfProseReading: restoredReadingForDraft(key),
              setupSessionToken: snapshot.setupSessionToken,
              queuedEdit: snapshot.queuedEdit,
              doc: snapshot.doc,
              annotations: [...snapshot.annotations],
              attachments: snapshot.attachments,
              attachmentTransfers: [],
              automaticReadingEnabled: snapshot.automaticReadingEnabled !== false
            }
            const projectId = snapshot.retrySessionOwner?.projectId ?? draftProjectsRef.current[key]
            if (projectId) writeComposerDraft(projectId, key, draftsRef.current[key])
          }
        }
        if (!active) retainIfEmpty(draftKey)
        else if (boundDraftKey && boundDraftKey !== snapshot.draftKey)
          retainIfEmpty(snapshot.draftKey)
        else if (reportConflict) reportNewerDraftKept(snapshot)
        return false
      }
      if (
        !preserveOnConflict &&
        (versionsRef.current[snapshot.draftKey] ?? 0) !== snapshot.version
      ) {
        reportNewerDraftKept(snapshot)
        return false
      }
      if (preserveOnConflict) markChanged(draftKey)
      else schedulePersistDraft(draftKey)
      clearUndo(draftKey)
      clearPastedTextUndo(draftKey)
      clearHistory(draftKey)
      if (active) {
        retrySessionOwnerRef.current = retryOwnerForDraft(draftKey)
        restoredPdfProseReadingRef.current = projectRestoredPdfProseReading(
          restoredReadingForDraft(draftKey),
          pdfProseRegionsScopeRef.current,
          [...pdfProseReadingSourcesRef.current, ...draftPdfProseReadingSources(snapshot)]
        )
        setActiveSetupSessionToken(snapshot.setupSessionToken)
        setActiveQueuedEdit(snapshot.queuedEdit)
        setActiveDoc(snapshot.doc)
        setActiveAnnotations([...snapshot.annotations])
        setActiveAttachments(snapshot.attachments)
        setActiveAutomaticReadingEnabled(snapshot.automaticReadingEnabled !== false)
        return true
      }
      draftsRef.current[draftKey] = {
        retrySessionOwner: retryOwnerForDraft(draftKey),
        restoredPdfProseReading: restoredReadingForDraft(draftKey),
        setupSessionToken: snapshot.setupSessionToken,
        queuedEdit: snapshot.queuedEdit,
        doc: snapshot.doc,
        annotations: [...snapshot.annotations],
        attachments: snapshot.attachments,
        attachmentTransfers: draftsRef.current[draftKey]?.attachmentTransfers ?? [],
        automaticReadingEnabled: snapshot.automaticReadingEnabled !== false
      }
      return true
    },
    [
      captureDraftAttachments,
      clearAdmissionProjection,
      reportNewerDraftKept,
      draftsRef,
      versionsRef,
      deletedDraftKeysRef,
      clearUndo,
      clearPastedTextUndo,
      clearHistory,
      markChanged,
      schedulePersistDraft,
      restoreFailedSendRef,
      setActiveQueuedEdit,
      setActiveSetupSessionToken,
      releaseHistoryResources,
      setActiveAttachments,
      setActiveAnnotations,
      setActiveDoc,
      setActiveAutomaticReadingEnabled
    ]
  )
  useLayoutEffect(() => {
    restoreFailedSendRef.current = restoreFailedSendHere
    return () => {
      if (restoreFailedSendRef.current === restoreFailedSendHere)
        restoreFailedSendRef.current = undefined
    }
  }, [restoreFailedSendRef, restoreFailedSendHere])
  const restoreFailedSend = useCallback<
    WorkspaceComposerController['lifecycle']['restoreFailedSend']
  >(
    (...args) => (restoreFailedSendRef.current ?? restoreFailedSendHere)(...args),
    [restoreFailedSendRef, restoreFailedSendHere]
  )

  const captureRevision = useCallback(
    (revisionDoc: ComposerDoc, revisionAnnotations: Annotation[]): ComposerSendSnapshot => ({
      draftKey: currentDraftKey,
      version: versionsRef.current[currentDraftKey] ?? 0,
      doc: revisionDoc,
      annotations: [...revisionAnnotations],
      attachments: [],
      automaticReadingEnabled: true
    }),
    [currentDraftKey, versionsRef]
  )
  // Stable identity across renders: the transcript memo compares the annotation callbacks it
  // receives, so an inline closure here would defeat that memo on every composer re-render.
  const addAnnotation = useCallback(
    (annotation: Annotation): AnnotationValidationError | undefined => {
      const source = replayAnnotationTarget(annotation)
      if (
        source &&
        (activeSession?.parentSessionId
          ? source.projectId !== activeSession.projectId ||
            source.sourceSessionId !== activeSession.parentSessionId
          : annotationsRef.current.some((item) => {
              const previous = replayAnnotationTarget(item)
              return (
                previous &&
                (previous.projectId !== source.projectId ||
                  previous.sourceSessionId !== source.sourceSessionId)
              )
            }))
      )
        return 'invalid'
      const retained = source
        ? annotationsRef.current.filter((item) => !replayAnnotationTarget(item))
        : annotationsRef.current
      const next = [...retained, annotation]
      const validation = validateAnnotations(next, docToText(docRef.current))
      if (validation) return validation
      clearPastedTextUndo()
      clearHistory(activeDraftKeyRef.current)
      captureUndo()
      markChanged()
      setActiveAnnotations(next)
      return undefined
    },
    [
      activeSession,
      captureUndo,
      clearHistory,
      clearPastedTextUndo,
      markChanged,
      setActiveAnnotations
    ]
  )
  const updateAnnotationNote = useCallback(
    (id: string, note: string): AnnotationValidationError | undefined => {
      const next = annotationsRef.current.map((annotation) =>
        annotation.id === id
          ? annotation.kind === 'text'
            ? { ...annotation, note: note.trim() || undefined }
            : { ...annotation, note: note.trim() }
          : annotation
      )
      const validation = validateAnnotations(next, docToText(docRef.current))
      if (validation) return validation
      clearPastedTextUndo()
      clearHistory(activeDraftKeyRef.current)
      captureUndo()
      markChanged()
      setActiveAnnotations(next)
      return undefined
    },
    [captureUndo, clearHistory, clearPastedTextUndo, markChanged, setActiveAnnotations]
  )
  const removeAnnotation = useCallback(
    (id: string): void => {
      const next = annotationsRef.current.filter((annotation) => annotation.id !== id)
      if (next.length === annotationsRef.current.length) return
      clearPastedTextUndo()
      clearHistory(activeDraftKeyRef.current)
      captureUndo()
      markChanged()
      setActiveAnnotations(next)
    },
    [captureUndo, clearHistory, clearPastedTextUndo, markChanged, setActiveAnnotations]
  )

  const admissionProjectionActive =
    admissionProjection !== undefined &&
    (admissionMatchesSession(admissionProjection, activeSession) ||
      (!activeSession &&
        admissionProjection.messageId === undefined &&
        admissionProjection.draftKey === currentDraftKey &&
        admissionProjection.projectId === (activeProjectId ?? 'default-project')))
  const visibleAnnotations = useMemo(
    () =>
      admissionProjectionActive &&
      (activeSession?.runtimeContext?.sessionContext?.bindings.length ?? 0) === 0
        ? [
            ...annotations,
            ...admissionProjection.annotations.filter(
              (annotation) => !annotations.some((current) => current.id === annotation.id)
            )
          ]
        : annotations,
    [activeSession, admissionProjection, admissionProjectionActive, annotations]
  )
  const visibleReadingContexts =
    admissionProjectionActive && durableReadingBindings.length === 0
      ? admissionHasNoLinkedPdfs(admissionProjection, activeSession)
        ? readingContexts
        : admissionProjection.readingBindings
      : readingContexts

  const automaticReadingAttachments = admissionProjectionActive
    ? durableReadingBindings.length > 0 ||
      admissionHasNoLinkedPdfs(admissionProjection, activeSession)
      ? []
      : admissionProjection.automaticAttachments
    : automaticReadingEnabled
      ? automaticStagedReadingContexts.map((attachment) => ({
          id: attachment.id,
          name: attachment.originalName || attachment.name
        }))
      : []

  const visionModelMissing = error === VISION_MODEL_NOT_CONFIGURED_MESSAGE
  return {
    view: {
      queuedEdit,
      get doc(): ComposerDoc {
        return docStore.getSnapshot()
      },
      subscribeDoc: docStore.subscribe,
      getDoc: docStore.getSnapshot,
      annotations: visibleAnnotations,
      attachments,
      transfers,
      error: visionModelMissing ? annotationValidationMessage('visual-model-required', t) : error,
      errorFailure: visionModelMissing
        ? { category: 'configuration', reason: 'configuration/vision-model', diagnostics: {} }
        : undefined,
      attachmentNotice: uploadController.view.attachmentNotice,
      errorDetail,
      errorProviderValidations,
      historyStatus,
      isHistoryBrowsing: historyBrowsingKey === currentDraftKey,
      isUploading,
      isWslSetupDraft: setupSessionToken !== undefined,
      caretRequest,
      // The live reading position stays out of the view: the chip no longer displays it, and
      // captureSend snapshots it straight from the store.
      readingContext: {
        bindings: visibleReadingContexts,
        pendingBindingId: pdfContextPendingBindingId,
        isPending: isPdfContextPending || admissionProjectionActive,
        automaticAttachmentCount: automaticReadingAttachments.length,
        automaticAttachments: automaticReadingAttachments
      }
    },
    actions: {
      cancelQueuedEdit: (): void => {
        clearUndo()
        clearHistory(activeDraftKeyRef.current)
        markChanged()
        setActiveQueuedEdit(undefined)
      },
      discardWslSetupDraft: (): boolean => {
        if (setupSessionTokenRef.current === undefined) return false
        return clearDraft(activeDraftKeyRef.current)
      },
      changeDoc,
      appendLiterature: (draftKey, references): boolean => {
        if (activeDraftKeyRef.current !== draftKey || !canStageAttachments) return false
        const next = appendLiteratureMentions(docRef.current, references)
        if (!next) return false
        changeDoc(next)
        return true
      },
      addAnnotation,
      updateAnnotationNote,
      removeAnnotation,
      navigateHistory,
      stageFiles,
      stagePastedText,
      cancelTransfer,
      retryTransfer,
      removeAttachment: removeComposerAttachment,
      restorePastedText,
      undo,
      redo,
      setError,
      setPreviewError,
      linkReadingContext,
      openReadingContext,
      unlinkReadingContext,
      dismissAutomaticReading
    },
    lifecycle: {
      discussionDraftConflict: (projectId, sourceId) => {
        const targets = annotationsRef.current.map(replayAnnotationTarget).filter(Boolean)
        if (targets.length)
          return targets.some(
            (target) => target!.projectId !== projectId || target!.sourceSessionId !== sourceId
          )
        const media = captureDraftAttachments()
        return (
          docRef.current.nodes.some((node) => node.type !== 'text' || node.text.length > 0) ||
          annotationsRef.current.length > 0 ||
          media.attachments.length > 0 ||
          media.attachmentTransfers.length > 0 ||
          Boolean(
            queuedEditRef.current || retrySessionOwnerRef.current || setupSessionTokenRef.current
          )
        )
      },
      captureSend,
      consumePdfProseReading,
      preserveAdmissionContext,
      bindAdmissionContext,
      captureRevision,
      clearDraft,
      restoreFailedSend,
      discardSnapshot: (snapshot) =>
        releaseHistoryResources([{ attachments: snapshot.attachments, attachmentTransfers: [] }]),
      hasUnfinishedTransfers,
      beginSessionDeletion,
      settleSessionDeletion: (draftKey, deleted): void => {
        settleSessionDeletion(draftKey, deleted)
        if (!deleted) return
        dictation.reset(draftKey, true)
        removeComposerDrafts(draftProjectsRef.current[draftKey] ?? projectIdRef.current, draftKey)
        dirtyDraftKeysRef.current.delete(draftKey)
        if (dirtyDraftKeysRef.current.size === 0) cancelScheduledPersist()
        delete draftsRef.current[draftKey]
        delete versionsRef.current[draftKey]
        deletedDraftKeysRef.current.add(draftKey)
        if (activeDraftKeyRef.current !== draftKey) return
        restoredPdfProseReadingRef.current = undefined
        setActiveSetupSessionToken(undefined)
        clearHistory(draftKey)
        setActiveDoc(emptyDoc)
        setActiveQueuedEdit(undefined)
        setActiveAnnotations([])
        clearActiveAttachments()
        setError(null)
      }
    }
  }
}

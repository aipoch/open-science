import { DiagnosticDetails } from '@/components/diagnostic-details'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { TooltipProvider } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import {
  applyPdfContentFirstPolicy,
  createPdfTranslationBinder,
  isCurrentTranslation,
  isPdfTranslationResultExtension,
  rememberPdfTranslationExtraction,
  type PdfRendition,
  type PdfTranslation,
  type PdfTranslationResults,
  type PdfTranslationSource,
  type PdfTranslationUnit
} from '@aipoch/pdf-translation/reader'
import { isPdfTranslationLanguageSupported } from '@aipoch/pdf-translation/text'
import {
  ChevronDown,
  Columns2,
  FileText,
  Languages,
  LoaderCircle,
  SlidersHorizontal
} from 'lucide-react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { Collapsible } from 'radix-ui'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type RefObject,
  type SetStateAction
} from 'react'
import { useTranslation } from 'react-i18next'
import type { PdfDocumentSource } from '../../../../../../shared/pdf-document-source'
import type { PdfStructureSource } from '../../../../../../shared/pdf-structure'
import type { PreviewFileRendererProps } from '../preview-types'
import { PdfTranslationActionHint } from './PdfTranslationActionHint'
import { PdfTranslationControls } from './PdfTranslationControls'
import { PdfTranslationEditions } from './PdfTranslationEditions'
import { PdfTranslationExport } from './PdfTranslationExport'
import { PdfTranslationPreparation } from './PdfTranslationPreparation'
import {
  PdfTranslationHighlight,
  PdfTranslationMarkers,
  PdfTranslationSidebar
} from './PdfTranslationView'
import { usePdfTranslationAgent } from './use-pdf-translation-agent'
import type { usePdfTranslationCheckpoint } from './use-pdf-translation-checkpoint'
import {
  usePdfTranslationDocument,
  type PdfTranslationArtifact,
  type PdfTranslationDocumentState
} from './use-pdf-translation-document'
import {
  restorePdfTranslationJob,
  usePdfTranslationJob,
  type PdfTranslationExecutor,
  type PdfTranslationOptions
} from './use-pdf-translation-job'
import { usePdfTranslationPreparation } from './use-pdf-translation-preparation'

type PdfDocument = PDFDocumentProxy
type PdfTranslationSourceIdentity = Readonly<{ sourceChecksum: string; sourceSizeBytes: number }>
export type PdfTranslationReadyDocument = Extract<PdfTranslationDocumentState, { status: 'ready' }>

export type PdfTranslationBridgeSnapshot = Readonly<{
  resourceRequestKey: string
  currentTranslation?: PdfTranslation
  pairedDocument?: PdfTranslationReadyDocument
  registerTranslatedPageDisposer?: (dispose: () => void) => () => void
  jobStatus: 'idle' | 'running' | 'completed' | 'cancelled' | 'error'
  jobDone: number
  jobTotal: number
  docStatus: 'idle' | 'loading' | 'ready' | 'error'
  docPhase?: 'generating' | 'validating'
  translationPanelLoading: boolean
  preparingFirstTranslationPdf: boolean
  pdfRenditionUnavailableReason: string
  showPdfRefreshControl: boolean
  updateAvailable: boolean
  refreshTranslationPdf: (unitId?: string) => void
  selectTranslation: (unit: PdfTranslationUnit, fragmentIndex: number) => void
  MarkersComponent: typeof PdfTranslationMarkers
  HighlightComponent: typeof PdfTranslationHighlight
}>

export type PdfTranslationRuntimeProps = Readonly<{
  document: PdfDocument | null
  pageCount: number
  resourceRequestKey: string
  path: string
  name: string
  selectedVersionId?: string
  sourceIdentity?: PdfTranslationSourceIdentity
  attachmentVersionId?: string
  figuresSource?: PdfStructureSource
  presentation?: PreviewFileRendererProps['presentation']
  suppliedTranslationSource?: PdfTranslationSource
  suppliedTranslation?: PdfTranslationResults
  translationLayout?: 'reflow'
  translationExecutor?: PdfTranslationExecutor
  useAgentTranslation?: boolean
  translationDocumentSource?: PdfDocumentSource
  translationArtifact?: PdfTranslationArtifact
  preparationAvailable: boolean
  onPdfTranslationChange?: PreviewFileRendererProps['onPdfTranslationChange']
  recovery: ReturnType<typeof usePdfTranslationCheckpoint>
  suppressedRecoveryKey?: string
  onSuppressRecoveryKey: (key?: string) => void
  showTranslationSidebar: boolean
  effectiveRendition: PdfRendition
  focusedTranslation: boolean
  reflowUnits: readonly PdfTranslationUnit[]
  reflowPageNumbers?: readonly number[]
  reflowPageForSource: (pageNumber: number) => number
  viewPageForSource: (pageNumber: number) => number
  translationQuery: string
  onTranslationQueryChange: (query: string) => void
  translationSearchOpen: boolean
  onTranslationSearchOpenChange: (open: boolean) => void
  selectedTranslation?: string
  onSelectedTranslationChange: (id?: string) => void
  onTranslationReviewOpenChange: (open: boolean) => void
  onShowParagraphMarkersChange: (show: boolean) => void
  onSetTranslationOpen: (open: boolean) => void
  onSetNotesOpen: (open: boolean) => void
  onOpenTranslationSidebar: () => void
  onChangeRendition: (next: PdfRendition) => void
  onChangeRenditionFromSidebar: (next: PdfRendition) => void
  captureViewportAnchor: () => void
  scheduleReaderAction: (action: () => void) => void
  scrollToPage: (pageNumber: number) => void
  navigateToPage: (pageNumber: number) => void
  scrollRef: RefObject<HTMLDivElement | null>
  translationCloseRef: RefObject<HTMLButtonElement | null>
  pdfRefreshControl: ReactNode
  onBridgeChange: Dispatch<SetStateAction<PdfTranslationBridgeSnapshot | undefined>>
}>

export const PdfTranslationRuntime = ({
  document,
  pageCount,
  resourceRequestKey,
  path,
  name,
  selectedVersionId,
  sourceIdentity,
  attachmentVersionId,
  figuresSource,
  presentation = 'reader',
  suppliedTranslationSource,
  suppliedTranslation,
  translationLayout,
  translationExecutor,
  useAgentTranslation = false,
  translationDocumentSource,
  translationArtifact,
  preparationAvailable,
  onPdfTranslationChange,
  recovery,
  suppressedRecoveryKey,
  onSuppressRecoveryKey,
  showTranslationSidebar,
  effectiveRendition,
  focusedTranslation,
  reflowUnits,
  reflowPageNumbers,
  reflowPageForSource,
  viewPageForSource,
  translationQuery,
  onTranslationQueryChange,
  translationSearchOpen,
  onTranslationSearchOpenChange,
  selectedTranslation,
  onSelectedTranslationChange,
  onTranslationReviewOpenChange,
  onShowParagraphMarkersChange,
  onSetTranslationOpen,
  onSetNotesOpen,
  onOpenTranslationSidebar,
  onChangeRendition,
  onChangeRenditionFromSidebar,
  captureViewportAnchor,
  scheduleReaderAction,
  scrollToPage,
  navigateToPage,
  scrollRef,
  translationCloseRef,
  pdfRefreshControl,
  onBridgeChange
}: PdfTranslationRuntimeProps): React.JSX.Element => {
  const { t } = useTranslation()
  const agentTranslationExecutor = usePdfTranslationAgent()
  const resolvedTranslationExecutor =
    translationExecutor ?? (useAgentTranslation ? agentTranslationExecutor : undefined)
  const effectiveTranslationExecutor =
    translationDocumentSource &&
    translationDocumentSource.checksum !== sourceIdentity?.sourceChecksum
      ? undefined
      : resolvedTranslationExecutor

  const [draftContentFirst, setDraftContentFirst] = useState(false)
  const [translationSetupKey, setTranslationSetupKey] = useState<string>()
  const translationSetupOpen = translationSetupKey === resourceRequestKey
  const pendingNewTranslation = useRef<
    | {
        key: string
        document: PdfDocument
        options: PdfTranslationOptions
      }
    | undefined
  >(undefined)
  const [verifiedTranslation, setVerifiedTranslation] = useState<{
    input: PdfTranslationResults
    source: PdfTranslationSource
    value: PdfTranslation
    document: PdfDocument
    status: ReturnType<typeof usePdfTranslationJob>['state']['status']
    language?: string
    contentFirst?: boolean
  }>()

  const recoverySuppressed = suppressedRecoveryKey === resourceRequestKey
  const recoveryCheckpoint = recoverySuppressed ? undefined : recovery.checkpoint
  const recoveryLoading = recovery.selecting || (!recoverySuppressed && recovery.loading)
  const recoveryError = recoverySuppressed ? false : recovery.error

  const translationStructureContext = useMemo(
    () =>
      figuresSource && sourceIdentity
        ? { source: figuresSource, identity: sourceIdentity }
        : undefined,
    [figuresSource, sourceIdentity]
  )
  const preparation = usePdfTranslationPreparation(
    preparationAvailable ? document : null,
    resourceRequestKey,
    attachmentVersionId,
    sourceIdentity,
    recoveryCheckpoint,
    translationStructureContext
  )
  const preparedJobSource = useMemo(() => {
    if (preparation.state.status !== 'ready') return undefined
    const extraction = preparation.state.extraction
    if (recoveryCheckpoint || !draftContentFirst) return extraction.source
    const source = applyPdfContentFirstPolicy(extraction.source)
    rememberPdfTranslationExtraction({ ...extraction, source })
    return source
  }, [preparation.state, recoveryCheckpoint, draftContentFirst])
  const jobSource =
    document && presentation !== 'search'
      ? preparation.state.status === 'ready'
        ? preparedJobSource
        : suppliedTranslationSource?.resourceRequestKey === resourceRequestKey &&
            suppliedTranslationSource.fingerprint === document.fingerprints?.[0]
          ? suppliedTranslationSource
          : undefined
      : undefined
  const prepareFullText = preparation.start
  useEffect(() => {
    if (recoveryCheckpoint && preparation.state.status === 'idle') prepareFullText()
  }, [prepareFullText, preparation.state.status, recoveryCheckpoint])
  const translationJob = usePdfTranslationJob(
    jobSource,
    effectiveTranslationExecutor,
    recoveryCheckpoint
  )
  useEffect(() => {
    const pending = pendingNewTranslation.current
    if (!pending) return
    if (
      pending.key !== resourceRequestKey ||
      pending.document !== document ||
      preparation.state.status === 'error' ||
      preparation.state.status === 'cancelled'
    ) {
      pendingNewTranslation.current = undefined
      return
    }
    if (preparation.state.status === 'idle') prepareFullText()
    else if (preparation.state.status === 'ready') {
      // Start only after React has installed the freshly extracted source in the job owner.
      pendingNewTranslation.current = undefined
      translationJob.restart(pending.options)
    }
  }, [resourceRequestKey, document, preparation.state.status, prepareFullText, translationJob])
  const {
    status: translationStatus,
    done: translatedCount,
    total: translationTotal
  } = translationJob.state
  const cancelTranslation = translationJob.cancel
  const savedTranslationKey = translationJob.state.results?.checkpoint?.key
  const refreshEditions = recovery.refreshEditions
  useEffect(() => {
    if (translationStatus !== 'idle') refreshEditions()
  }, [translationStatus, savedTranslationKey, refreshEditions])
  useLayoutEffect(() => {
    onPdfTranslationChange?.(
      translationStatus === 'running'
        ? { done: translatedCount, total: translationTotal, cancel: cancelTranslation }
        : undefined
    )
  }, [
    onPdfTranslationChange,
    translationStatus,
    translatedCount,
    translationTotal,
    cancelTranslation
  ])
  useLayoutEffect(
    () => () => onPdfTranslationChange?.(undefined),
    [onPdfTranslationChange, resourceRequestKey]
  )
  const recoveryMismatch = useMemo(
    () =>
      Boolean(
        recoveryCheckpoint && jobSource && !restorePdfTranslationJob(jobSource, recoveryCheckpoint)
      ),
    [recoveryCheckpoint, jobSource]
  )

  const translationSource = translationJob.state.results?.source ?? suppliedTranslationSource
  const translation = translationJob.state.results ?? suppliedTranslation
  const bindTranslation = useMemo(() => createPdfTranslationBinder(), [])
  // Edition snapshots may have different blocks. Keep the last verified edition
  // intact while the replacement is checked, only within this exact reader/PDF.
  const switchingEdition = Boolean(
    recoveryCheckpoint &&
    translation?.checkpoint?.key === recoveryCheckpoint.key &&
    verifiedTranslation?.input.checkpoint &&
    verifiedTranslation.input.checkpoint.key !== recoveryCheckpoint.key &&
    verifiedTranslation.document === document &&
    verifiedTranslation.source.resourceRequestKey === resourceRequestKey
  )
  const currentTranslation = useMemo(() => {
    if (
      presentation === 'search' ||
      !translation ||
      translationSource?.resourceRequestKey !== resourceRequestKey ||
      verifiedTranslation?.document !== document
    )
      return undefined
    if (switchingEdition) return verifiedTranslation.value
    if (verifiedTranslation.source !== translationSource) return undefined
    if (verifiedTranslation.input === translation) return verifiedTranslation.value
    return isPdfTranslationResultExtension(verifiedTranslation.input, translation, true)
      ? verifiedTranslation.value
      : undefined
  }, [
    document,
    presentation,
    resourceRequestKey,
    translation,
    translationSource,
    verifiedTranslation,
    switchingEdition
  ])
  const setupTranslationStatus = switchingEdition ? verifiedTranslation!.status : translationStatus
  const restoringTranslation = Boolean(
    recoveryCheckpoint &&
    // An empty recovered job has no rendition to verify; expose its explicit retry controls.
    (preparation.state.status !== 'ready' || translationStatus === 'idle' || translation) &&
    !currentTranslation &&
    !recoveryError &&
    !recoveryMismatch &&
    preparation.state.status !== 'error' &&
    preparation.state.status !== 'cancelled'
  )
  const translationLanguage = translationJob.state.options?.language ?? recoveryCheckpoint?.language
  const contentFirst =
    translationJob.state.options?.contentFirst ?? recoveryCheckpoint?.contentFirst
  const savedTranslationLanguage = switchingEdition
    ? verifiedTranslation?.language
    : translationLanguage
  const supportsTranslatedPdf =
    savedTranslationLanguage === undefined ||
    isPdfTranslationLanguageSupported(savedTranslationLanguage)
  const languagePdfReason = supportsTranslatedPdf
    ? undefined
    : t(
        'PDF generation is unavailable for this language. Saved text translations remain available.'
      )
  const outputLayout = (switchingEdition ? verifiedTranslation?.contentFirst : contentFirst)
    ? 'reflow'
    : !translationJob.state.options && !recoveryCheckpoint
      ? translationLayout
      : undefined
  const translatedDocument = usePdfTranslationDocument(
    document,
    // Keep the last verified snapshot readable while newly completed paragraphs are checked.
    currentTranslation && (supportsTranslatedPdf || translationArtifact)
      ? verifiedTranslation?.input
      : undefined,
    translationArtifact,
    resourceRequestKey,
    captureViewportAnchor,
    outputLayout,
    translationStatus === 'running',
    translationStructureContext
  )
  const pairedDocument = translatedDocument.ready
  const preparingFirstTranslationPdf =
    !pairedDocument && (restoringTranslation || translatedDocument.state.status === 'loading')
  const pdfRenditionUnavailableReason =
    languagePdfReason ??
    (translatedDocument.state.status === 'error'
      ? t('The translated PDF could not be prepared. Read the translated text in the sidebar.')
      : preparingFirstTranslationPdf
        ? t('Preparing translated PDF…')
        : t('Available when the translated PDF is ready.'))
  const translationPanelLoading =
    preparingFirstTranslationPdf &&
    translationJob.state.status !== 'running' &&
    !currentTranslation?.units.length
  const translationComplete = useMemo(
    () =>
      Boolean(
        currentTranslation &&
        translationSource &&
        currentTranslation.units.length ===
          translationSource.units.filter((unit) => !unit.sourceOnly).length
      ),
    [currentTranslation, translationSource]
  )
  const canRetryPdfGeneration =
    supportsTranslatedPdf &&
    translatedDocument.state.status === 'error' &&
    !translatedDocument.state.retryUnchanged &&
    ['busy', 'timeout', 'worker-failed', 'validation-failed', 'source-mismatch'].includes(
      translatedDocument.state.failure.code
    )

  useEffect(() => {
    if (!translationSource || !translation || !document || presentation === 'search') return
    const controller = new AbortController()
    void bindTranslation(
      translationSource,
      translation,
      document,
      resourceRequestKey,
      controller.signal
    )
      .then((value) => {
        if (!controller.signal.aborted)
          setVerifiedTranslation(
            value
              ? {
                  input: translation,
                  source: translationSource,
                  value,
                  document,
                  status: translationStatus,
                  language: translationLanguage,
                  contentFirst
                }
              : undefined
          )
      })
      .catch(() => {
        if (!controller.signal.aborted) setVerifiedTranslation(undefined)
      })
    return () => controller.abort()
  }, [
    translationSource,
    translation,
    document,
    resourceRequestKey,
    presentation,
    bindTranslation,
    translationStatus,
    translationLanguage,
    contentFirst
  ])

  const refreshTranslationPdf = (unitId?: string): void => {
    if (!supportsTranslatedPdf || translatedDocument.state.status === 'loading') return
    if (effectiveRendition === 'original') onChangeRendition('translated')
    scrollRef.current?.focus({ preventScroll: true })
    translatedDocument.refresh(unitId)
  }

  const selectTranslation = useCallback(
    (unit: PdfTranslationUnit, fragmentIndex: number): void => {
      onSelectedTranslationChange(unit.id)
      if (
        !isCurrentTranslation(unit) ||
        !unit.translation.toLocaleLowerCase().includes(translationQuery.trim().toLocaleLowerCase())
      )
        onTranslationQueryChange('')
      captureViewportAnchor()
      onSetNotesOpen(false)
      onSetTranslationOpen(true)
      scheduleReaderAction(() => {
        const sourcePage = unit.fragments[fragmentIndex].pageNumber
        const target = reflowUnits.find((value) => value.id === unit.id)
        const outputPage =
          effectiveRendition === 'translated' ||
          (effectiveRendition === 'compare' && focusedTranslation)
            ? target?.fragments[Math.min(fragmentIndex, target.fragments.length - 1)]?.pageNumber
            : undefined
        const mapped =
          effectiveRendition !== 'original' && reflowPageNumbers
            ? reflowPageForSource(sourcePage)
            : sourcePage
        scrollToPage(outputPage ?? (mapped > 0 ? mapped : sourcePage))
        const anchor = Array.from(
          scrollRef.current?.querySelectorAll<HTMLElement>('[data-translation-highlight]') ?? []
        ).find(
          (element) =>
            element.dataset.translationSource === unit.id &&
            element.dataset.translationFragment === String(fragmentIndex) &&
            Boolean(element.closest('[data-pdf-translated-page]')) ===
              (effectiveRendition === 'translated' ||
                (effectiveRendition === 'compare' && focusedTranslation))
        )
        anchor?.scrollIntoView({ block: 'center' })
        const sidebar = scrollRef.current
          ?.closest('[data-pdf-preview-root]')
          ?.querySelector('[data-pdf-translation-sidebar]')
        if (!sidebar?.contains(globalThis.document.activeElement))
          scrollRef.current?.focus({ preventScroll: true })
      })
    },
    [
      captureViewportAnchor,
      scheduleReaderAction,
      scrollToPage,
      scrollRef,
      onSelectedTranslationChange,
      onTranslationQueryChange,
      onSetNotesOpen,
      onSetTranslationOpen,
      translationQuery,
      effectiveRendition,
      focusedTranslation,
      reflowUnits,
      reflowPageNumbers,
      reflowPageForSource
    ]
  )
  const collapseTranslation = useCallback(
    () => onSelectedTranslationChange(undefined),
    [onSelectedTranslationChange]
  )

  const canRetryFixedPdfLayout =
    !switchingEdition &&
    translationStatus !== 'running' &&
    translatedDocument.state.status === 'ready' &&
    translatedDocument.unfilledUnitIds.length > 0
  const showPdfRefreshControl =
    supportsTranslatedPdf &&
    (outputLayout === 'reflow'
      ? !switchingEdition &&
        Boolean(currentTranslation?.units.length || translation?.failedUnitIds?.length) &&
        (translatedDocument.state.status !== 'error' || canRetryPdfGeneration)
      : Boolean(
          pairedDocument &&
          (translatedDocument.updateAvailable ||
            translatedDocument.state.status === 'loading' ||
            canRetryFixedPdfLayout)
        ))

  const selectTranslationRef = useRef(selectTranslation)
  const refreshTranslationPdfRef = useRef(refreshTranslationPdf)
  const registerTranslatedPageDisposerRef = useRef(translatedDocument.registerDisposer)
  useLayoutEffect(() => {
    selectTranslationRef.current = selectTranslation
    refreshTranslationPdfRef.current = refreshTranslationPdf
    registerTranslatedPageDisposerRef.current = translatedDocument.registerDisposer
  })
  const stableSelectTranslation = useCallback(
    (unit: PdfTranslationUnit, fragmentIndex: number): void =>
      selectTranslationRef.current(unit, fragmentIndex),
    []
  )
  const stableRefreshTranslationPdf = useCallback(
    (unitId?: string): void => refreshTranslationPdfRef.current(unitId),
    []
  )
  const stableRegisterTranslatedPageDisposer = useCallback(
    (dispose: () => void): (() => void) => registerTranslatedPageDisposerRef.current(dispose),
    []
  )

  const docStatus = translatedDocument.state.status
  const docPhase =
    translatedDocument.state.status === 'loading' ? translatedDocument.state.phase : undefined
  const updateAvailable = translatedDocument.updateAvailable

  const bridgeSnapshot = useMemo<PdfTranslationBridgeSnapshot>(
    () => ({
      resourceRequestKey,
      currentTranslation,
      pairedDocument,
      registerTranslatedPageDisposer: stableRegisterTranslatedPageDisposer,
      jobStatus: translationStatus,
      jobDone: translatedCount,
      jobTotal: translationTotal,
      docStatus,
      docPhase,
      translationPanelLoading,
      preparingFirstTranslationPdf,
      pdfRenditionUnavailableReason,
      showPdfRefreshControl,
      updateAvailable,
      refreshTranslationPdf: stableRefreshTranslationPdf,
      selectTranslation: stableSelectTranslation,
      MarkersComponent: PdfTranslationMarkers,
      HighlightComponent: PdfTranslationHighlight
    }),
    [
      resourceRequestKey,
      currentTranslation,
      pairedDocument,
      stableRegisterTranslatedPageDisposer,
      translationStatus,
      translatedCount,
      translationTotal,
      docStatus,
      docPhase,
      translationPanelLoading,
      preparingFirstTranslationPdf,
      pdfRenditionUnavailableReason,
      showPdfRefreshControl,
      updateAvailable,
      stableRefreshTranslationPdf,
      stableSelectTranslation
    ]
  )

  useLayoutEffect(() => {
    onBridgeChange(bridgeSnapshot)
  }, [onBridgeChange, bridgeSnapshot])

  useLayoutEffect(
    () => () =>
      onBridgeChange((current) =>
        current?.resourceRequestKey === resourceRequestKey ? undefined : current
      ),
    [onBridgeChange, resourceRequestKey]
  )

  const translationControls = (
    <PdfTranslationControls
      key={resourceRequestKey}
      executor={effectiveTranslationExecutor}
      state={translationJob.state}
      ready={Boolean(jobSource) && !recoveryLoading && !recoveryError && !switchingEdition}
      hasTranslatableText={Boolean(jobSource?.units.some((unit) => !unit.sourceOnly))}
      onStart={(options) =>
        translationJob.start({
          ...options,
          ...(attachmentVersionId ? { attachmentVersionId } : {}),
          ...(translationDocumentSource ? { documentSource: translationDocumentSource } : {})
        })
      }
      onCancel={translationJob.cancel}
      onContentFirstChange={setDraftContentFirst}
      onSkip={effectiveTranslationExecutor?.skip ? translationJob.skipUnit : undefined}
      onNewTranslation={(options) => {
        if (!document) return
        setDraftContentFirst(options.contentFirst ?? false)
        onSuppressRecoveryKey(resourceRequestKey)
        const requestedOptions = {
          ...options,
          ...(attachmentVersionId ? { attachmentVersionId } : {}),
          ...(translationDocumentSource ? { documentSource: translationDocumentSource } : {})
        }
        pendingNewTranslation.current = undefined
        if (preparationAvailable) {
          translationJob.reset()
          preparation.reset()
          pendingNewTranslation.current = {
            key: resourceRequestKey,
            document,
            options: requestedOptions
          }
        } else {
          translationJob.restart(requestedOptions)
        }
        onTranslationQueryChange('')
        onSelectedTranslationChange(undefined)
        onShowParagraphMarkersChange(false)
        onChangeRendition('original')
        onOpenTranslationSidebar()
      }}
    />
  )

  const pdfGenerationNotice = languagePdfReason ? (
    <p role="status" className="px-5 py-3 text-xs text-muted-foreground">
      {languagePdfReason}
    </p>
  ) : translatedDocument.state.status === 'error' ? (
    <Alert
      level="warning"
      variant="inline"
      role="alert"
      className="m-4"
      title={t('Could not prepare translated PDF')}
      actions={{
        primary: canRetryPdfGeneration
          ? {
              label: t('Retry PDF generation'),
              onClick: () => {
                translationCloseRef.current?.focus({ preventScroll: true })
                translatedDocument.retry()
              }
            }
          : undefined,
        secondary: translatedDocument.state.failure.pageNumber
          ? {
              label: t('Locate issue'),
              onClick: () => {
                if (translatedDocument.state.status !== 'error') return
                const { failure, unitId } = translatedDocument.state
                const unit = currentTranslation?.units.find((item) => item.id === unitId)
                onChangeRendition('original')
                onSetTranslationOpen(true)
                onSetNotesOpen(false)
                onSelectedTranslationChange(unit?.id)
                onTranslationQueryChange('')
                scheduleReaderAction(() => {
                  scrollToPage(failure.pageNumber!)
                  const anchor = Array.from(
                    scrollRef.current?.querySelectorAll<HTMLElement>(
                      '[data-translation-highlight]'
                    ) ?? []
                  ).find(
                    (element) =>
                      element.dataset.translationSource === unit?.id &&
                      !element.closest('[data-pdf-translated-page]') &&
                      unit?.fragments[Number(element.dataset.translationFragment)]?.pageNumber ===
                        failure.pageNumber
                  )
                  anchor?.scrollIntoView({ block: 'center' })
                  scrollRef.current?.focus({ preventScroll: true })
                })
              }
            }
          : undefined
      }}
      description={
        <>
          <div>
            {
              {
                'unsupported-layout': t(
                  'This layout could not be preserved safely. The text translation is still available.'
                ),
                annotations: t(
                  'This PDF contains links or annotations that cannot yet be preserved safely.'
                ),
                'multi-region': t(
                  'A paragraph spans multiple regions. PDF placement is not yet supported.'
                ),
                font: t('The translated text needs unsupported glyphs or text shaping.'),
                overflow: t('The translated text does not fit its original region.'),
                'source-mismatch': t('The source text could not be matched safely to PDF objects.'),
                busy: t('PDF generation is busy. Retry after another document finishes.'),
                timeout: t(
                  'PDF generation timed out. You can retry using the existing translations.'
                ),
                'invalid-input': t(
                  'This document exceeds PDF generation limits or has invalid source data.'
                ),
                'worker-failed': t(
                  'PDF generation stopped unexpectedly. You can retry using the existing translations.'
                ),
                'validation-failed': t(
                  'The generated PDF did not pass verification. The text translation is still available.'
                )
              }[translatedDocument.state.failure.code]
            }
          </div>
          {
            <div className="space-y-2 text-xs text-muted-foreground">
              {translatedDocument.state.failure.pageNumber ? (
                <p>
                  {t('Page {{page}}', {
                    page: translatedDocument.state.failure.pageNumber
                  })}
                </p>
              ) : null}
              <p>
                {translatedDocument.state.retryUnchanged
                  ? t(
                      'Rebuilding encountered the same issue. Your translations are still available.'
                    )
                  : canRetryPdfGeneration
                    ? t(
                        'Text translations are kept. Retrying PDF generation does not call the model.'
                      )
                    : t('Text translations remain available.')}
              </p>
              <DiagnosticDetails
                copyable
                displayCode={`pdf-generation:${translatedDocument.state.failure.code}`}
                detail={[
                  `pdf-generation:${translatedDocument.state.failure.code}`,
                  translatedDocument.state.details,
                  translatedDocument.state.unitId
                    ? `unit=${translatedDocument.state.unitId}`
                    : undefined
                ]
                  .filter(Boolean)
                  .join('\n')}
              />
            </div>
          }
        </>
      }
    />
  ) : null

  return (
    <>
      {translationPanelLoading ? (
        <div
          role="status"
          className="flex min-h-48 flex-1 flex-col items-center justify-center gap-3 px-6 py-10 text-sm text-muted-foreground"
        >
          <LoaderCircle
            aria-hidden="true"
            className="size-5 animate-spin motion-reduce:animate-none"
          />
          <span>
            {translatedDocument.state.status === 'loading' &&
            translatedDocument.state.phase === 'validating'
              ? t('Checking translated PDF…')
              : t('Preparing translated PDF…')}
          </span>
        </div>
      ) : null}
      <div
        className={cn(
          'flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain',
          translationPanelLoading && 'hidden'
        )}
        aria-hidden={translationPanelLoading}
        inert={translationPanelLoading}
        aria-busy={recovery.selecting || switchingEdition}
      >
        {recoveryError || recoveryMismatch ? (
          <Alert
            level="warning"
            variant="inline"
            role="alert"
            className="m-4"
            title={t('Could not restore saved translation')}
            description={t(
              'Reopen this PDF to retry. Saved text must match the current source before it can be restored.'
            )}
            actions={{
              primary: recoveryError
                ? {
                    label: t('Retry'),
                    onClick: recovery.retry
                  }
                : undefined
            }}
          />
        ) : null}
        <Collapsible.Root
          open={
            !currentTranslation ||
            setupTranslationStatus === 'running' ||
            setupTranslationStatus === 'cancelled' ||
            setupTranslationStatus === 'error' ||
            preparation.state.status === 'running' ||
            translationSetupOpen
          }
          onOpenChange={(open) => setTranslationSetupKey(open ? resourceRequestKey : undefined)}
        >
          {currentTranslation &&
          setupTranslationStatus !== 'running' &&
          setupTranslationStatus !== 'cancelled' &&
          setupTranslationStatus !== 'error' &&
          preparation.state.status !== 'running' ? (
            <div className="px-4 py-2">
              <Collapsible.Trigger asChild>
                <Button
                  variant="outline"
                  size="sm"
                  className="group h-8 w-full justify-between rounded-lg px-3 text-xs font-medium shadow-none"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <SlidersHorizontal className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="truncate">{t('Translation settings')}</span>
                  </span>
                  <ChevronDown
                    className="size-3.5 shrink-0 transition-transform group-data-[state=open]:rotate-180"
                    aria-hidden="true"
                  />
                </Button>
              </Collapsible.Trigger>
            </div>
          ) : null}
          <Collapsible.Content className="space-y-3" inert={switchingEdition}>
            {preparationAvailable ? (
              <PdfTranslationPreparation
                state={preparation.state}
                showReadyStatus={!currentTranslation}
                pageCount={pageCount}
                onStart={preparation.start}
                onCancel={preparation.cancel}
                compact={restoringTranslation}
                onNavigate={(page) => {
                  navigateToPage(viewPageForSource(page))
                  scrollRef.current?.focus({ preventScroll: true })
                }}
              />
            ) : null}
            {!restoringTranslation && (resolvedTranslationExecutor || !currentTranslation)
              ? translationControls
              : null}
          </Collapsible.Content>
        </Collapsible.Root>
        {!restoringTranslation && (recovery.editions.length > 0 || recovery.editionError) ? (
          <div className="px-4 pt-2">
            <PdfTranslationEditions
              editions={recovery.editions}
              selectedKey={savedTranslationKey ?? recoveryCheckpoint?.key}
              error={recovery.editionError}
              loading={recovery.selecting || switchingEdition}
              disabledReason={
                translationStatus === 'running'
                  ? t('Wait for the current translation to finish or cancel it.')
                  : preparation.state.status === 'running'
                    ? t('Wait for text preparation to finish or cancel it.')
                    : recovery.selecting || recovery.loading || switchingEdition
                      ? t('Loading…')
                      : undefined
              }
              onRetry={recovery.refreshEditions}
              onSelect={(id) => {
                if (
                  translationStatus === 'running' ||
                  preparation.state.status === 'running' ||
                  recovery.selecting
                )
                  return
                void recovery.selectEdition(id).then((selected) => {
                  if (!selected) return
                  onSuppressRecoveryKey(undefined)
                  onTranslationQueryChange('')
                  onSelectedTranslationChange(undefined)
                  onShowParagraphMarkersChange(false)
                  onChangeRendition('original')
                })
              }}
              onDelete={async (id) => {
                const removed = recovery.editions.find((edition) => edition.id === id)
                const active = removed?.key === (savedTranslationKey ?? recoveryCheckpoint?.key)
                const deleted = await recovery.deleteEdition(id)
                if (deleted && active) {
                  translationJob.reset()
                  onSuppressRecoveryKey(undefined)
                  onTranslationQueryChange('')
                  onSelectedTranslationChange(undefined)
                  onShowParagraphMarkersChange(false)
                  onChangeRendition('original')
                }
                return deleted
              }}
            />
          </div>
        ) : null}
        {!restoringTranslation && currentTranslation ? (
          <TooltipProvider delayDuration={100} skipDelayDuration={300}>
            <div className="flex items-center gap-1 px-4 py-3" data-pdf-translation-view-actions>
              <div
                role="group"
                aria-label={t('PDF rendition')}
                className="grid min-w-0 flex-1 grid-cols-3 gap-1 rounded-lg bg-muted/50 p-1"
              >
                {(
                  [
                    {
                      value: 'original',
                      label: t('Original'),
                      icon: FileText,
                      name: t('Original PDF')
                    },
                    {
                      value: 'translated',
                      label: t('Translation'),
                      icon: Languages,
                      name: t('View translated PDF')
                    },
                    {
                      value: 'compare',
                      label: t('Compare'),
                      icon: Columns2,
                      name: t('Compare PDFs')
                    }
                  ] as const
                ).map(({ value, label, icon: Icon, name }) => {
                  const unavailable = value !== 'original' && !pairedDocument
                  const button = (
                    <Button
                      type="button"
                      size="sm"
                      variant={effectiveRendition === value ? 'default' : 'ghost'}
                      className="h-8 w-full min-w-0 gap-0.5 rounded-md px-1 text-[11px]"
                      aria-label={name}
                      aria-pressed={effectiveRendition === value}
                      disabled={unavailable}
                      onClick={() => onChangeRenditionFromSidebar(value)}
                    >
                      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                      <span className="truncate">{label}</span>
                    </Button>
                  )
                  return (
                    <PdfTranslationActionHint
                      key={value}
                      reason={unavailable ? pdfRenditionUnavailableReason : undefined}
                      className="w-full"
                    >
                      {button}
                    </PdfTranslationActionHint>
                  )
                })}
              </div>
              {pdfRefreshControl}
            </div>
          </TooltipProvider>
        ) : null}
        {!restoringTranslation &&
        pairedDocument &&
        translationComplete &&
        translatedDocument.isCurrent ? (
          <PdfTranslationExport
            key={resourceRequestKey}
            document={pairedDocument.document}
            navigationOmitted={pairedDocument.navigationOmitted}
            path={path}
            versionId={selectedVersionId}
            name={name}
            hasRetainedOriginalText={
              pairedDocument.originalUnitCount > 0 || Boolean(translation?.failedUnitIds?.length)
            }
            showExportButton={false}
          />
        ) : null}
        {!restoringTranslation && showTranslationSidebar ? pdfGenerationNotice : null}
        {!restoringTranslation && currentTranslation ? (
          <PdfTranslationSidebar
            translation={currentTranslation}
            retainedUnitIds={pairedDocument?.retainedUnitIds}
            unfilledUnitIds={
              !supportsTranslatedPdf && !pairedDocument
                ? currentTranslation.units.map((unit) => unit.id)
                : translatedDocument.unfilledUnitIds
            }
            layoutFailures={translatedDocument.layoutFailures}
            unchangedLayoutUnitIds={translatedDocument.unchangedLayoutUnitIds}
            onRetryLayout={
              supportsTranslatedPdf && outputLayout !== 'reflow' ? refreshTranslationPdf : undefined
            }
            layoutBusy={translatedDocument.state.status === 'loading' || switchingEdition}
            layoutPending={
              preparingFirstTranslationPdf ||
              (supportsTranslatedPdf &&
                !pairedDocument &&
                translatedDocument.state.status === 'idle')
            }
            onRetryUnit={
              supportsTranslatedPdf && resolvedTranslationExecutor && translationJob.state.options
                ? translationJob.retryUnit
                : undefined
            }
            retryingUnitId={
              translationJob.state.status === 'running'
                ? translationJob.state.retryUnitId
                : undefined
            }
            retryDisabled={translationJob.state.status === 'running' || switchingEdition}
            query={translationQuery}
            onQueryChange={onTranslationQueryChange}
            selectedId={selectedTranslation}
            collapsed={translatedDocument.state.status !== 'error' || Boolean(pairedDocument)}
            onReviewOpenChange={onTranslationReviewOpenChange}
            onSelect={selectTranslation}
            onCollapse={collapseTranslation}
            searchOpen={translationSearchOpen}
            onSearchOpenChange={onTranslationSearchOpenChange}
          />
        ) : null}
      </div>
    </>
  )
}

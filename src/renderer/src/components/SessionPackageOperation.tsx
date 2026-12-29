import {
  hasImportedAttachments,
  invalidateImportedAttachments
} from '@/lib/package-attachments/use-package-attachments'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import {
  openPackageAttachment,
  openPackageGuide,
  packageGuideId,
  revealPackageGuide
} from '@/lib/package-attachments/package-attachment-actions'
import {
  getPackageIntroduction,
  type PackageAttachmentGroup
} from '../../../shared/package-attachment'
import { PackageWebOmissions } from './PackageWebOmissions'
import { importSessionPackage } from '@/lib/session-package-import'
import {
  packageOperationPresentation,
  primaryBrowserTransfer
} from '@/lib/package-operation-presentation'
import { WEB_CALLER_LOCATION_ATTRIBUTE } from '../../../shared/web-caller-location'
import { WEB_EVENT_SURFACE_ATTRIBUTE } from '../../../shared/web-event-connection'
import { PackageImportSelection } from './PackageImportSelection'
import { PackageImportQueue } from './PackageImportQueue'
import { useEffect, useId, useRef, useState } from 'react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import * as Dialog from '@/components/ui/dialog'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { WorkflowDialogLayout } from '@/components/ui/workflow-dialog-frame'
import {
  Check,
  ChevronDown,
  CircleAlert,
  Clock3,
  Copy,
  Gauge,
  Info,
  LoaderCircle,
  PackageOpen,
  X
} from 'lucide-react'
import { SciencePackageIcon } from '@/components/app-icons/custom-glyphs'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Alert } from '@/components/ui/alert'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import {
  dialogBodyClassName,
  dialogCancelButtonClassName,
  dialogCloseButtonClassName,
  dialogFooterClassName,
  dialogHeaderClassName,
  dialogOverlayClassName,
  dialogPanelClassName,
  dialogSectionChevronClassName,
  dialogSectionClassName,
  dialogSectionTriggerClassName,
  dialogTitleClassName
} from '@/components/ui/dialog-chrome'
import { packageOperationActive, usePackageOperationStore } from '@/stores/package-operation-store'
import type {
  BrowserPackageTransfer,
  PackageOperationRequest,
  PackageOperationSnapshot
} from '../../../shared/session-package'

import { PackageFileSelection } from './PackageFileSelection'
import type {
  PackageAttachmentPreviewDialog,
  PackageAttachmentSize
} from './PackageAttachmentSelection'
import {
  formatPackageBytes as bytes,
  PACKAGE_IO_RATE_OPTIONS,
  packageImportPercent
} from '../../../shared/session-package'
import { useNavigationStore } from '@/stores/navigation-store'
import { useProjectStore } from '@/stores/project-store'
import { isImportedSession } from '@/stores/session-actionability'
import { useSessionStore } from '@/stores/session-store'
import { useSettingsStore } from '@/stores/settings-store'
import { useTeamCaseStore } from '@/stores/team-cases-store'
import {
  previewTab,
  sessionTab,
  useWorkspaceTabs,
  type WorkspaceTab,
  type WorkspaceTabs
} from '@/stores/workspace-tabs-store'
import { drainWorkspaceRuntimeEventsForPersistence } from '@/lib/acp/useWorkspaceAgentRuntime'
import { forkSession } from '@/lib/session-fork'
import { flushSessionPersistence } from '@/lib/session-persistence/session-persistence'

const packageErrorText = (error: string | undefined, t: TFunction): string | undefined =>
  error === 'Required Web execution evidence cannot be shared under the current data policy.'
    ? t(
        'Could not create the session package. Export diagnostics from the session menu for troubleshooting.'
      )
    : error

function shouldAdjustFirstImportLayout(sessionId: string): boolean {
  if (window.matchMedia?.('(max-width: 767px)').matches) return false
  // Imported sessions are the durable source of truth for both new and upgraded profiles.
  return !useSessionStore
    .getState()
    .sessions.some((session) => session.id !== sessionId && isImportedSession(session))
}

// This pure guard is exported for the lifecycle regression test below.
// eslint-disable-next-line react-refresh/only-export-components
export function shouldApplyFirstImportPreviewResize({
  stillSelected,
  source,
  guide,
  initialLayout,
  initialPanelState,
  initialPreviewWidth,
  currentLayout,
  currentPanelState,
  currentPreviewWidth
}: {
  stillSelected: boolean
  source: WorkspaceTab
  guide: WorkspaceTab
  initialLayout: WorkspaceTabs
  initialPanelState: 'open' | 'collapsed'
  initialPreviewWidth?: number
  currentLayout: WorkspaceTabs | undefined
  currentPanelState: 'open' | 'collapsed'
  currentPreviewWidth?: number
}): boolean {
  return (
    stillSelected &&
    currentLayout?.conversation === initialLayout.conversation &&
    currentLayout.conversation.active === source &&
    currentLayout.preview.active === guide &&
    currentLayout.conversationCollapsed === initialLayout.conversationCollapsed &&
    currentPanelState !== 'collapsed' &&
    (initialPanelState !== 'open' ||
      initialPreviewWidth === undefined ||
      currentPreviewWidth === undefined ||
      Math.abs(currentPreviewWidth - initialPreviewWidth) <= 1)
  )
}

const openPackageSession = (operation: PackageOperationSnapshot): boolean => {
  const identity = operation.result?.imported
  if (!identity) return false
  const { projectId, sessionId } = identity
  if (operation.kind !== 'import')
    return useNavigationStore.getState().openSession(projectId, sessionId, 'user')
  return useNavigationStore.getState().openSession(projectId, sessionId, 'user', () => {
    const revision = useNavigationStore.getState().explicitNavigationRevision
    const initial = useWorkspaceTabs.getState().projects[projectId]
    const panel = usePreviewWorkbenchStore.getState().panelState
    const conversation = sessionTab(sessionId)
    const firstImport =
      initial?.conversation.active === conversation && shouldAdjustFirstImportLayout(sessionId)
    if (firstImport) {
      useWorkspaceTabs.setState({
        panelRequest: {
          projectId,
          tab: conversation,
          revision,
          action: 'collapse-sidebar'
        }
      })
    }
    const cancel = (): void => {
      const request = useWorkspaceTabs.getState().panelRequest
      if (
        request?.projectId === projectId &&
        request.tab === conversation &&
        request.revision === revision &&
        request.action === 'collapse-sidebar'
      )
        useWorkspaceTabs.setState({ panelRequest: undefined })
    }
    const stillSelected = (): boolean => {
      const navigation = useNavigationStore.getState()
      return (
        navigation.explicitNavigationRevision === revision &&
        navigation.view === 'workspace' &&
        navigation.activeProjectId === projectId &&
        useSessionStore.getState().selectedSessionId === sessionId
      )
    }
    // The imported conversation owns the first fresh read, including any retry.
    invalidateImportedAttachments(projectId)
    const isCurrent = (): boolean => {
      const current = useWorkspaceTabs.getState().projects[projectId]
      return (
        !!initial &&
        current?.conversation === initial.conversation &&
        current.preview === initial.preview &&
        current.conversationCollapsed === initial.conversationCollapsed &&
        usePreviewWorkbenchStore.getState().panelState === panel &&
        stillSelected()
      )
    }
    const open = (): void => {
      if (!isCurrent()) return
      const source = initial.conversation
      const guide = previewTab(packageGuideId(projectId, sessionId))
      const guideLayout = useWorkspaceTabs.getState().projects[projectId]
      const guidePanelState = usePreviewWorkbenchStore.getState().panelState
      const guidePreviewWidth = document
        .getElementById('right-panel-resizable')
        ?.getBoundingClientRect().width
      const onActivated = (): void => {
        // A dirty preview can defer activation past a navigation or user resize.
        const current = useWorkspaceTabs.getState().projects[projectId]
        const currentPreviewWidth = document
          .getElementById('right-panel-resizable')
          ?.getBoundingClientRect().width
        if (
          !shouldApplyFirstImportPreviewResize({
            stillSelected: stillSelected(),
            source: source.active!,
            guide,
            initialLayout: guideLayout!,
            initialPanelState: guidePanelState,
            initialPreviewWidth: guidePreviewWidth,
            currentLayout: current,
            currentPanelState: usePreviewWorkbenchStore.getState().panelState,
            currentPreviewWidth
          })
        )
          return
        useWorkspaceTabs.setState({
          panelRequest: { projectId, tab: guide, revision, action: 'narrow-preview' }
        })
      }
      let consumed = false
      const onReady = (group?: PackageAttachmentGroup): void => {
        if (consumed) return
        consumed = true
        if (!group) return
        const note = getPackageIntroduction(group.index)
        const layout = useWorkspaceTabs.getState().projects[projectId]
        if (
          note &&
          layout?.conversation === source &&
          source.active === conversation &&
          layout.preview.active === guide &&
          !layout.conversationCollapsed &&
          stillSelected()
        ) {
          openPackageAttachment(group, note, 'conversation')
        }
      }
      openPackageGuide(projectId, sessionId, onReady, firstImport ? onActivated : undefined)
    }
    usePackageOperationStore.setState({
      pendingGuide: { projectId, sessionId, isCurrent, open, cancel }
    })
  })
}

const isImportCheck = (operation: PackageOperationSnapshot): boolean =>
  !operation.browserReceiptOnly &&
  !operation.useCaseDownload &&
  operation.kind === 'import' &&
  operation.state === 'running' &&
  ['preparing', 'copying', 'validating'].includes(operation.progress.phase)

const operationStatus = (
  operation: PackageOperationSnapshot,
  t: TFunction
): { phase: string; status: string; waiting: boolean; busy: boolean; description?: string } => {
  const download = operation.useCaseDownload
  const downloadPercent = download?.totalBytes
    ? Math.min(100, Math.floor((download.completedBytes / download.totalBytes) * 100))
    : undefined
  const phase = download
    ? downloadPercent === undefined
      ? t('Preparing download…')
      : downloadPercent === 100
        ? t('Verifying download…')
        : t('Downloading {{percent}}%', { percent: downloadPercent })
    : {
        preparing: operation.kind === 'fork' ? t('Preparing fork…') : t('Preparing package…'),
        selecting:
          operation.kind === 'import'
            ? t('Choose a destination project')
            : t('Choose package contents'),
        copying: t('Copying files…'),
        validating: t('Validating package…'),
        compressing: t('Compressing package…'),
        saving: t('Saving package…'),
        uploading: t('Uploading package…'),
        importing: operation.kind === 'fork' ? t('Copying research…') : t('Importing research…'),
        'choosing-location': t('Waiting for a save location…'),
        confirming: t('Waiting for import confirmation…'),
        cleaning: t('Cleaning temporary files…')
      }[operation.progress.phase]
  const receiptState = primaryBrowserTransfer(operation)?.state
  const status = operation.browserReceiptOnly
    ? receiptState === 'preparing'
      ? t('Preparing to receive package…')
      : receiptState === 'failed'
        ? t('Package operation failed')
        : receiptState === 'receiving'
          ? t('Receiving package…')
          : receiptState === 'waiting'
            ? t('Waiting for browser…')
            : receiptState === 'cancelling'
              ? t('Cancelling and cleaning up…')
              : t('Transfer cancelled')
    : operation.state === 'succeeded'
      ? operation.cleanupPending && operation.kind === 'fork'
        ? t('Completed, cleanup pending')
        : operation.kind === 'fork'
          ? t('Fork completed')
          : operation.kind === 'import'
            ? t('Session imported')
            : operation.result?.uploadedCase
              ? t('Session package uploaded')
              : operation.sensitiveContent?.length
                ? t('Package saved. Review sensitive content before sharing.')
                : t('Session package exported')
      : operation.state === 'failed'
        ? operation.kind === 'fork'
          ? t('Fork failed')
          : t('Package operation failed')
        : operation.state === 'cancelled'
          ? operation.kind === 'fork'
            ? t('Fork cancelled')
            : t('Package operation cancelled')
          : operation.state === 'cancelling'
            ? t('Cancelling and cleaning up…')
            : isImportCheck(operation)
              ? t('Checking Session package…')
              : phase
  const waiting =
    operation.state !== 'cancelling' &&
    packageOperationActive(operation) &&
    ['selecting', 'choosing-location', 'confirming'].includes(operation.progress.phase)
  const busy = packageOperationActive(operation) && !waiting
  const description =
    operation.state === 'cancelling' ||
    (packageOperationActive(operation) && operation.progress.phase === 'cleaning')
      ? t('Removing temporary files. Keep the app open until cleanup finishes.')
      : waiting
        ? operation.sensitiveExportReview
          ? undefined
          : operation.progress.phase === 'confirming'
            ? t('Review the package summary before importing.')
            : operation.progress.phase === 'choosing-location'
              ? t('Choose where to save the package in the system dialog.')
              : t('Choose package contents')
        : undefined
  return {
    phase,
    status: operation.sensitiveExportReview ? t('Sensitive content') : status,
    waiting,
    busy,
    description
  }
}

const importStageLabel = (
  stage: NonNullable<PackageOperationSnapshot['progress']['importStage']>,
  t: TFunction
): string =>
  ({
    'read-archive': t('Reading package…'),
    'verify-archive': t('Verifying package files…'),
    'prepare-preview': t('Validating package…'),
    'validate-preview': t('Checking package relationships…'),
    'import-files': t('Importing files…'),
    'verify-files': t('Verifying imported files…'),
    'prepare-validation': t('Preparing final validation…'),
    'validate-import': t('Checking imported relationships…'),
    publish: t('Finishing import…')
  })[stage]

const PackageProgressMeter = ({
  operation,
  compact = false
}: {
  operation: PackageOperationSnapshot
  compact?: boolean
}): React.JSX.Element | null => {
  const { t } = useTranslation()
  const { waiting, phase } = operationStatus(operation, t)
  const importPercent =
    operation.kind === 'import' && !operation.browserReceiptOnly && !operation.useCaseDownload
      ? (operation.progress.overallPercent ?? packageImportPercent(operation.progress))
      : undefined
  if ((operation.state !== 'running' && operation.state !== 'succeeded') || waiting) return null
  const { completedBytes, totalBytes, completedFiles, totalFiles, importStage } = operation.progress
  if (importPercent !== undefined && operation.progress.phase !== 'cleaning') {
    const percent = operation.state === 'succeeded' ? 100 : Math.min(99, Math.floor(importPercent))

    const stageLabel =
      operation.state === 'succeeded'
        ? t('Session imported')
        : importStage
          ? importStageLabel(importStage, t)
          : phase
    return (
      <div className="space-y-2">
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-xs text-muted-foreground">{stageLabel}</span>
          <span className={'text-sm font-semibold tabular-nums'}>{percent}%</span>
        </div>
        <div
          role="progressbar"
          aria-label={t('Overall import progress (estimated)')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-valuetext={`${stageLabel}: ${percent}%`}
          className="h-2 w-full overflow-hidden rounded-full bg-muted"
        >
          <div
            aria-hidden="true"
            style={{ width: `${percent}%` }}
            className="h-full rounded-full bg-primary transition-[width] duration-300 ease-out motion-reduce:transition-none"
          />
        </div>
      </div>
    )
  }
  if (operation.state !== 'running') return null
  if (isImportCheck(operation))
    return (
      <div className="space-y-2 text-xs text-muted-foreground">
        <p>
          {totalBytes !== undefined && operation.progress.phase === 'validating'
            ? t('Reading package…')
            : totalFiles !== undefined
              ? t('Checking {{completed}} of {{total}} files…', {
                  completed: completedFiles ?? 0,
                  total: totalFiles
                })
              : phase}
        </p>
        {completedBytes !== undefined && totalBytes !== undefined ? (
          <p className="tabular-nums">
            {bytes(completedBytes)} / {bytes(totalBytes)}
          </p>
        ) : null}
        {operation.ioBytesPerSecond !== undefined ? (
          <p className="tabular-nums">
            {t('Disk activity: {{speed}}/s', { speed: bytes(operation.ioBytesPerSecond) })}
          </p>
        ) : null}
      </div>
    )
  const measurable = totalBytes !== undefined && totalBytes > 0 && completedBytes !== undefined
  const percent = measurable
    ? Math.min(100, Math.max(0, Math.floor((completedBytes / totalBytes) * 100)))
    : undefined
  if (!measurable)
    return (
      <>
        <div
          role="progressbar"
          aria-label={t('Package progress')}
          aria-valuetext={phase}
          className="h-2 w-full overflow-hidden rounded-full bg-muted"
        >
          <div
            aria-hidden="true"
            className="h-full w-1/3 rounded-full bg-primary motion-safe:animate-[install-progress-indeterminate_1.2s_ease-in-out_infinite]"
          />
        </div>
      </>
    )
  return (
    <div className="space-y-2">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-xs text-muted-foreground">
          {compact ? `${bytes(completedBytes)} / ${bytes(totalBytes)}` : phase}
        </span>
        {percent !== undefined ? (
          <span className={'text-sm font-semibold tabular-nums'}>{percent}%</span>
        ) : null}
      </div>
      <progress
        aria-label={t('Package progress')}
        aria-valuetext={percent !== undefined ? `${phase}: ${percent}%` : undefined}
        className="block h-2 w-full overflow-hidden rounded-full accent-primary [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-primary"
        max={measurable ? totalBytes : undefined}
        value={measurable ? completedBytes : undefined}
      />
      {!compact ? (
        <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 text-xs tabular-nums text-muted-foreground">
          {measurable ? (
            <span>
              {bytes(completedBytes)} / {bytes(totalBytes)}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

const BrowserTransferRow = ({
  transfer,
  onCancel
}: {
  transfer: BrowserPackageTransfer
  onCancel: () => Promise<void>
}): React.JSX.Element => {
  const { t } = useTranslation()
  const [pending, setPending] = useState(false)
  const cancel = async (): Promise<void> => {
    setPending(true)
    try {
      await onCancel()
    } finally {
      setPending(false)
    }
  }
  return (
    <section
      aria-label={transfer.filename}
      className="space-y-2 rounded-lg border border-border p-3"
    >
      <p className="break-all text-sm font-medium">{transfer.filename}</p>
      <div className="flex items-center justify-between gap-3">
        <p role="status" className="text-sm text-muted-foreground">
          {transfer.state === 'preparing'
            ? t('Preparing to receive package…')
            : transfer.state === 'failed'
              ? t('Package operation failed')
              : transfer.state === 'waiting'
                ? t('Waiting for browser…')
                : transfer.state === 'receiving'
                  ? t('Receiving package…')
                  : transfer.state === 'cancelling'
                    ? t('Cancelling and cleaning up…')
                    : t('Transfer cancelled')}
        </p>
        {(transfer.state !== 'cancelled' && transfer.state !== 'failed') ||
        transfer.cleanupPending ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={pending || transfer.state === 'cancelling'}
            onClick={() => void cancel()}
          >
            {transfer.cleanupPending ? t('Retry cleanup') : t('Cancel transfer')}
          </Button>
        ) : null}
      </div>
      {transfer.state === 'failed' ? (
        <Alert
          level="error"
          variant="inline"
          role="alert"
          description={t(
            'Unable to prepare browser import. Resolve the startup error and try again.'
          )}
        />
      ) : null}
      {transfer.cleanupPending ? (
        <Alert
          level="warning"
          variant="inline"
          role="alert"
          description={t(
            'Some temporary files could not be removed. Retry cleanup without repeating the transfer.'
          )}
        />
      ) : null}
      {transfer.state === 'receiving' ? (
        <PackageProgressMeter
          compact
          operation={{
            id: transfer.id,
            browserReceiptOnly: true,
            kind: 'import',
            state: 'running',
            progress: {
              phase: 'copying',
              completedBytes: transfer.completedBytes,
              totalBytes: transfer.totalBytes
            }
          }}
        />
      ) : null}
    </section>
  )
}

const OPERATION_FALLBACK_ICONS = {
  export: SciencePackageIcon,
  import: SciencePackageIcon,
  fork: PackageOpen
}

export const PackageExportProgressButton = ({
  iconOnly = false
}: {
  iconOnly?: boolean
}): React.JSX.Element | null => {
  const { t } = useTranslation()
  const {
    operation: sourceOperation,
    browserReceipt,
    open,
    dismissedId,
    setOpen
  } = usePackageOperationStore()
  const operation = packageOperationPresentation(sourceOperation, browserReceipt)
  if (
    !operation ||
    operation.kind !== 'export' ||
    operation.progress.phase === 'selecting' ||
    open ||
    dismissedId === operation.id
  )
    return null
  const { status, waiting, busy } = operationStatus(operation, t)
  const needsAttention = waiting || operation.cleanupPending
  const Icon =
    operation.state === 'failed'
      ? CircleAlert
      : needsAttention
        ? Clock3
        : operation.state === 'succeeded'
          ? Check
          : busy
            ? LoaderCircle
            : OPERATION_FALLBACK_ICONS[operation.kind]
  return (
    <Button
      variant="ghost"
      size="sm"
      className={cn(
        'h-8 min-w-8 max-w-40 shrink-0 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground',
        iconOnly && 'size-9 max-w-none p-0'
      )}
      aria-label={`${iconOnly ? `${t('Export Session package')}: ` : ''}${status} ${t('View progress')}`}
      title={iconOnly ? `${t('Export Session package')}: ${status}` : status}
      onClick={() => setOpen(true)}
    >
      <Icon
        className={`size-4 shrink-0 ${needsAttention ? 'text-status-warning-foreground dark:text-status-warning-dark-foreground' : operation.state === 'failed' ? 'text-status-failure-foreground dark:text-status-failure-dark-foreground' : operation.state === 'succeeded' ? 'text-status-success-foreground dark:text-status-success-dark-foreground' : 'text-primary'} ${busy && !needsAttention ? 'animate-spin motion-reduce:animate-none' : ''}`}
        aria-hidden="true"
      />
      {!iconOnly ? <span className="hidden truncate lg:inline">{status}</span> : null}
    </Button>
  )
}

export const PackageOperationIndicator = ({
  iconOnly = false
}: {
  iconOnly?: boolean
}): React.JSX.Element | null => {
  const { t } = useTranslation()
  const {
    operation: sourceOperation,
    browserReceipt,
    open,
    dismissedId,
    setOpen
  } = usePackageOperationStore()
  const awayFromHome = useNavigationStore((state) => state.view !== 'home')
  const operation = packageOperationPresentation(
    sourceOperation,
    browserReceipt,
    awayFromHome || open
  )
  if (
    !operation ||
    open ||
    dismissedId === operation.id ||
    ((operation.state === 'cancelled' || operation.state === 'succeeded') &&
      !operation.cleanupPending &&
      !operation.result?.imported &&
      !operation.result?.recovery &&
      !operation.importQueueFull &&
      !operation.pendingImports?.length) ||
    (operation.kind === 'export' && operation.progress.phase !== 'selecting')
  )
    return null
  const { status, waiting, busy } = operationStatus(operation, t)
  const configuringExport = operation.kind === 'export' && operation.state === 'awaiting-selection'
  const needsAttention =
    waiting ||
    operation.cleanupPending ||
    operation.result?.recovery ||
    operation.pendingImports?.length ||
    operation.importQueueFull
  const Icon =
    operation.state === 'failed'
      ? CircleAlert
      : needsAttention
        ? Clock3
        : busy
          ? LoaderCircle
          : OPERATION_FALLBACK_ICONS[operation.kind]
  const action = configuringExport ? t('Continue setup') : t('View progress')
  return (
    <span role="group" aria-label={t('Package progress')} className="inline-flex shrink-0">
      <span role="status" className="sr-only">
        {status}
      </span>
      <Button
        variant="ghost"
        size="sm"
        className={cn(
          'h-8 min-w-8 max-w-40 shrink-0 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground',
          iconOnly && 'size-9 max-w-none p-0'
        )}
        aria-label={`${status} ${action}`}
        title={status}
        onClick={() => setOpen(true)}
      >
        <Icon
          className={cn(
            'size-4 shrink-0',
            operation.state === 'failed'
              ? 'text-status-failure-foreground dark:text-status-failure-dark-foreground'
              : needsAttention
                ? 'text-status-warning-foreground dark:text-status-warning-dark-foreground'
                : 'text-primary',
            busy && !needsAttention && 'animate-spin motion-reduce:animate-none'
          )}
          aria-hidden="true"
        />
        <span className={iconOnly ? 'sr-only' : 'hidden truncate lg:inline'}>{action}</span>
      </Button>
    </span>
  )
}

// Measure the bounded content, not the animating shell, to avoid resize feedback loops.
// Local Web receives a staged package path instead of a desktop save dialog, so the browser
// saves it on demand. The save has to start inside this click: once the export promise resolves
// the user gesture is gone and showSaveFilePicker would reject with NotAllowedError.
const WebPackageDownloadButton = ({ filePath }: { filePath: string }): React.JSX.Element => {
  const { t } = useTranslation()
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const name = filePath.split(/[\\/]/).pop() ?? filePath
  const label =
    status === 'saving'
      ? t('Saving {{name}}', { name })
      : status === 'saved'
        ? t('Saved {{name}}', { name })
        : status === 'error'
          ? t('Download failed for {{name}}', { name })
          : t('Download {{name}}', { name })
  return (
    <Button
      variant="outline"
      disabled={status === 'saving'}
      aria-busy={status === 'saving'}
      onClick={() => {
        setStatus('saving')
        window.api
          .saveManagedFile({ source: 'local', path: filePath, suggestedName: name })
          .then((result) => setStatus(result.saved ? 'saved' : 'idle'))
          .catch(() => setStatus('error'))
      }}
    >
      {label}
    </Button>
  )
}

export const SessionPackageOperation = ({
  deferImports = false,
  attachmentPreviewDialog
}: {
  deferImports?: boolean
  attachmentPreviewDialog?: PackageAttachmentPreviewDialog
}): React.JSX.Element | null => {
  const { t } = useTranslation()
  const speedId = useId()
  const transferSettingsTitleId = useId()
  const riskId = useId()
  const {
    operation: sourceOperation,
    useCaseSlug,
    browserReceipt,
    open,
    teamCaseDraft,
    retryTeamCaseUpload,
    setTeamCaseDraft,
    receive,
    setOpen,
    dismiss: dismissLocal
  } = usePackageOperationStore()
  const team = useSettingsStore((state) => state.team)
  const awayFromHome = useNavigationStore((state) => state.view !== 'home')
  const currentProjectId = useNavigationStore((state) => state.activeProjectId)
  const operation = packageOperationPresentation(
    sourceOperation,
    browserReceipt,
    awayFromHome || open
  )
  const fallbackSessionTitle = useSessionStore((state) =>
    operation?.session
      ? state.sessions.find(
          (item) =>
            item.id === operation.session?.sessionId &&
            item.projectId === operation.session?.projectId
        )?.title
      : undefined
  )
  const destinationName = useProjectStore(
    (state) =>
      state.projects.find(
        (project) =>
          project.id ===
          (operation?.result?.imported?.projectId ?? operation?.importTarget?.projectId)
      )?.name
  )
  const [operationError, setError] = useState<{ id: string; message: string }>()
  const [discardAttachmentDraftFor, setDiscardAttachmentDraftFor] = useState<string>()
  const [busyAttachmentOperation, setBusyAttachmentOperation] = useState<string>()
  const discardTriggerRef = useRef<HTMLElement | null>(null)
  const [attachmentSize, setAttachmentSize] = useState<PackageAttachmentSize>()
  const [attachmentWarningDismissedFor, setAttachmentWarningDismissedFor] = useState<string>()
  const [retrying, setRetrying] = useState(false)
  const retryPending = useRef(false)
  const [copiedUploadOperationId, setCopiedUploadOperationId] = useState<string>()
  const copyTimerRef = useRef<number | null>(null)
  const [riskAcceptedFor, setRiskAcceptedFor] = useState<string>()
  if (riskAcceptedFor && (!open || riskAcceptedFor !== operation?.id)) setRiskAcceptedFor(undefined)
  const titleRef = useRef<HTMLHeadingElement>(null)
  const navigationIntent = useRef<{ operationId: string; revision: number } | undefined>(undefined)
  const refreshedUploadId = useRef<string | undefined>(undefined)
  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    },
    []
  )
  useEffect(() => {
    if (
      sourceOperation?.kind !== 'export' ||
      sourceOperation.state !== 'succeeded' ||
      !sourceOperation.result?.uploadedCase ||
      refreshedUploadId.current === sourceOperation.id
    )
      return
    refreshedUploadId.current = sourceOperation.id
    if (
      useSettingsStore.getState().team?.state === 'authenticated' &&
      typeof window.api?.sessions?.orgCasesList === 'function'
    ) {
      void useTeamCaseStore.getState().loadCases({ page: 1 })
    }
  }, [sourceOperation])
  const isWeb = document.documentElement.getAttribute(WEB_EVENT_SURFACE_ATTRIBUTE) === 'true'
  // Only remote Web loses the dialog: local Web and Electron both own these operations.
  const isRemoteWeb =
    isWeb && document.documentElement.getAttribute(WEB_CALLER_LOCATION_ATTRIBUTE) === 'remote'
  useEffect(() => {
    if (isRemoteWeb) return
    const native = window.api?.packagePresentation
    const subscribe = native?.onStateChanged ?? window.api?.sessions?.onPackageOperation
    if (!subscribe) return
    let received = false
    let disposed = false
    let eventRevision = 0
    const remove = subscribe((snapshot) => {
      const revision = ++eventRevision
      if (!native && snapshot?.kind === 'export' && snapshot.state === 'awaiting-selection') {
        void window.api.sessions
          .packageOperation({ action: 'snapshot' })
          .then((current) => {
            if (!disposed && eventRevision === revision) receive(current)
          })
          .catch(() => undefined)
        received = true
        return
      }
      received = true
      if (!disposed) receive(snapshot)
    })
    // Native presentation survives startup gates and fast transfers before this component mounts.
    const snapshot = native
      ? native.getState()
      : window.api.sessions.packageOperation?.({ action: 'snapshot' })
    void snapshot
      ?.then((snapshot) => {
        if (!disposed && !received) receive(snapshot)
      })
      .catch(() => undefined)
    return () => {
      disposed = true
      remove()
    }
  }, [receive, isRemoteWeb])
  const openedImport = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (
      isWeb ||
      sourceOperation?.kind !== 'import' ||
      sourceOperation.agent ||
      sourceOperation.browserReceiptOnly
    )
      return
    if (
      sourceOperation.state === 'running' &&
      navigationIntent.current?.operationId !== sourceOperation.id
    ) {
      navigationIntent.current = {
        operationId: sourceOperation.id,
        revision: useNavigationStore.getState().explicitNavigationRevision
      }
    }
    if (
      navigationIntent.current?.operationId !== sourceOperation?.id ||
      sourceOperation?.state !== 'succeeded' ||
      !sourceOperation.result?.imported ||
      openedImport.current === sourceOperation.id
    )
      return
    openedImport.current = sourceOperation.id
    const revision = navigationIntent.current?.revision
    if (revision !== useNavigationStore.getState().explicitNavigationRevision) return
    void useProjectStore
      .getState()
      .loadProjects()
      .then(() => {
        if (revision !== useNavigationStore.getState().explicitNavigationRevision) return
        openPackageSession(sourceOperation)
      })
      .catch(() => undefined)
  }, [sourceOperation, isWeb])
  const presentationOpen = Boolean(
    operation && open && !(operation.kind === 'import' && deferImports)
  )
  const [dialog, setDialog] = useState({ open: presentationOpen, revision: 0 })
  if (dialog.open !== presentationOpen) {
    // Replace any exiting overlay when reopening, but keep the dialog across receipt handoff.
    setDialog({
      open: presentationOpen,
      revision: dialog.revision + (presentationOpen ? 1 : 0)
    })
  }
  if (isRemoteWeb || !operation) return null
  const errorId = operation.browserReceiptOnly
    ? (primaryBrowserTransfer(operation)?.id ?? operation.id)
    : operation.id
  const error = operationError?.id === errorId ? operationError.message : undefined
  const active = packageOperationActive(operation)
  const title =
    operation.kind === 'fork'
      ? t('Fork Session')
      : operation.kind === 'export'
        ? t('Export Session package')
        : t('Import Session package')
  const { phase, status, waiting, busy, description } = operationStatus(operation, t)
  const canOverride =
    !isWeb &&
    operation.kind === 'export' &&
    operation.state === 'awaiting-selection' &&
    Boolean(operation.session && operation.sensitiveExportReview && !operation.cleanupPending)
  const canUploadToTeam =
    team?.state === 'authenticated' && !isRemoteWeb && !operation.browserReceiptOnly
  const copiedUploadCode = copiedUploadOperationId === operation.id
  const copyUploadCode = (code: string): void => {
    const targetOperationId = operation.id
    const markCopied = (): void => {
      setCopiedUploadOperationId(targetOperationId)
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null
        setCopiedUploadOperationId((current) =>
          current === targetOperationId ? undefined : current
        )
      }, 1500)
    }
    const copyViaTextarea = (): void => {
      const area = document.createElement('textarea')
      area.value = code
      area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      const copied = document.execCommand('copy')
      document.body.removeChild(area)
      if (!copied) throw new Error('copy failed')
    }
    const writeText = navigator.clipboard?.writeText
    if (writeText) {
      void writeText
        .call(navigator.clipboard, code)
        .then(markCopied)
        .catch(() => {
          try {
            copyViaTextarea()
            markCopied()
          } catch {
            // Ignore clipboard errors when copy is unavailable.
          }
        })
      return
    }
    try {
      copyViaTextarea()
      markCopied()
    } catch {
      // Ignore clipboard errors when copy is unavailable.
    }
  }
  const selecting = operation.state === 'awaiting-selection' && !operation.sensitiveExportReview
  const editingAttachments =
    selecting && operation.kind === 'export' && Boolean(operation.summary?.packageAttachments)
  const hasAttachmentWork =
    Boolean(operation.packageAttachmentDraft) || busyAttachmentOperation === operation.id
  const canHideProgress = active && !(editingAttachments && hasAttachmentWork)
  const confirmingDiscard = editingAttachments && discardAttachmentDraftFor === operation.id
  const attachmentBytes = attachmentSize?.operationId === operation.id ? attachmentSize.bytes : 0
  const showAttachmentSizeWarning =
    attachmentBytes > 10 * 1024 ** 2 && attachmentWarningDismissedFor !== operation.id
  const OperationIcon =
    operation.state === 'succeeded'
      ? Check
      : waiting
        ? Clock3
        : busy
          ? LoaderCircle
          : OPERATION_FALLBACK_ICONS[operation.kind]
  const respond = async (request: PackageOperationRequest): Promise<void> => {
    setError(undefined)
    if (request.action === 'confirm-import')
      navigationIntent.current = {
        operationId: operation.id,
        revision: useNavigationStore.getState().explicitNavigationRevision
      }
    try {
      if (request.action === 'cancel-browser-transfer' && window.api.packagePresentation)
        await window.api.packagePresentation.cancelTransfer(request.transferId)
      else await window.api.sessions.packageOperation(request)
    } catch (caught) {
      if (navigationIntent.current?.operationId === operation.id)
        navigationIntent.current = undefined
      setError({
        id: errorId,
        message: caught instanceof Error ? caught.message : String(caught)
      })
    }
  }
  const cancelExportSelection = (): void => {
    if (hasAttachmentWork) {
      const activeElement = document.activeElement
      discardTriggerRef.current = activeElement instanceof HTMLElement ? activeElement : null
      setDiscardAttachmentDraftFor(operation.id)
    } else {
      void respond({ action: 'cancel', operationId: operation.id })
    }
  }
  const dismiss = (): void => {
    if (
      isWeb &&
      operation.kind === 'import' &&
      operation.state === 'failed' &&
      operation.importRequestId &&
      !operation.cleanupPending &&
      !operation.result?.recovery
    ) {
      void window.api.sessions
        .packageOperation({
          action: 'discard-import',
          operationId: operation.id,
          requestId: operation.importRequestId
        })
        .then(dismissLocal)
        .catch((caught) =>
          setError({
            id: errorId,
            message: caught instanceof Error ? caught.message : String(caught)
          })
        )
    } else dismissLocal()
  }
  const retry = async (
    chooseAnotherPackage = false,
    allowSensitiveContent = false
  ): Promise<void> => {
    if (retryPending.current) return
    if (allowSensitiveContent && (!canOverride || riskAcceptedFor !== operation.id)) return
    retryPending.current = true
    setRiskAcceptedFor(undefined)
    setRetrying(true)
    setError(undefined)
    try {
      if (operation.kind === 'fork' && operation.session) {
        await forkSession({
          id: operation.session.sessionId,
          projectId: operation.session.projectId
        })
      } else if (operation.kind === 'export' && operation.session) {
        if (allowSensitiveContent)
          await window.api.sessions.packageOperation({
            action: 'export-with-sensitive-content',
            operationId: operation.id
          })
        else {
          await drainWorkspaceRuntimeEventsForPersistence(operation.session.sessionId)
          await flushSessionPersistence()
          await window.api.sessions.exportPackage(operation.session)
        }
      } else if (operation.importRequestId && !chooseAnotherPackage)
        await respond({ action: 'retry-import', operationId: operation.id })
      else if (isWeb) await importSessionPackage(operation.importTarget?.projectId)
      else await window.api.sessions.importPackage(operation.importTarget)
    } catch (caught) {
      setError({
        id: errorId,
        message: caught instanceof Error ? caught.message : String(caught)
      })
    } finally {
      retryPending.current = false
      setRetrying(false)
    }
  }
  const transferContent =
    active && (!waiting || selecting) && operation.progress.phase !== 'cleaning' ? (
      <div className={selecting ? 'space-y-2' : 'space-y-3 p-3'}>
        {operation.progress.currentFile ? (
          <p className="break-all text-xs text-muted-foreground">
            {operation.progress.currentFile}
          </p>
        ) : null}
        {operation.progress.totalFiles !== undefined ? (
          <p className="text-xs tabular-nums text-muted-foreground">
            {t('Files: {{completed}} / {{total}}', {
              completed: operation.progress.completedFiles ?? 0,
              total: operation.progress.totalFiles
            })}
          </p>
        ) : null}
        {busy && operation.ioBytesPerSecond !== undefined ? (
          <p className="text-xs tabular-nums text-muted-foreground">
            {t('Disk activity: {{speed}}/s', { speed: bytes(operation.ioBytesPerSecond) })}
          </p>
        ) : null}
        <div
          className={selecting ? 'grid gap-1' : 'flex flex-wrap items-center justify-between gap-3'}
        >
          <div className="flex items-center gap-1">
            <Label htmlFor={speedId} className={selecting ? 'text-muted-foreground' : undefined}>
              {t('Disk activity limit')}
            </Label>
            <TooltipProvider delayDuration={200}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t('Disk activity limit')}
                    className="text-muted-foreground"
                  >
                    <Info className="size-3.5" aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent className="max-w-72">
                  {t(
                    'Lower speeds reduce disk activity and take longer. The limit is shared by reads and writes.'
                  )}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </div>
          <Select
            value={
              operation.transferBytesPerSecond === undefined
                ? 'auto'
                : String(operation.transferBytesPerSecond)
            }
            disabled={operation.state === 'cancelling'}
            onValueChange={(value) =>
              void respond({
                action: 'set-speed',
                operationId: operation.id,
                bytesPerSecond: value === 'auto' ? null : Number(value)
              })
            }
          >
            <SelectTrigger
              id={speedId}
              aria-label={t('Disk activity limit')}
              className={cn('tabular-nums', !selecting && 'w-36 shrink-0')}
            >
              <SelectValue>
                {operation.transferBytesPerSecond === undefined
                  ? t('Auto')
                  : t('{{speed}}/s', { speed: bytes(operation.transferBytesPerSecond) })}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">{t('Auto')}</SelectItem>
              {PACKAGE_IO_RATE_OPTIONS.map((rate) => (
                <SelectItem key={rate} value={String(rate)}>
                  {t('{{speed}}/s', { speed: bytes(rate) })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
    ) : null
  const transferSettings =
    transferContent &&
    (selecting ? (
      <section aria-labelledby={transferSettingsTitleId} className="space-y-2 text-sm">
        <h4 id={transferSettingsTitleId} className="text-sm font-semibold text-foreground">
          {t('Transfer settings')}
        </h4>
        {transferContent}
      </section>
    ) : (
      <details className={cn('group/transfer', dialogSectionClassName)}>
        <Button
          asChild
          variant="ghost"
          className={cn(
            dialogSectionTriggerClassName,
            'cursor-pointer list-none group-open/transfer:rounded-b-none [&::-webkit-details-marker]:hidden'
          )}
        >
          <summary>
            <Gauge className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="min-w-0 flex-1">{t('Transfer details')}</span>
            <ChevronDown
              className={cn(dialogSectionChevronClassName, 'group-open/transfer:rotate-180')}
              aria-hidden="true"
            />
          </summary>
        </Button>
        {transferContent}
      </details>
    ))
  const openImported = async (): Promise<void> => {
    try {
      await useProjectStore.getState().loadProjects()
      // The desktop success receipt can still be open after automatic navigation.
      const imported = operation.result?.imported
      if (
        operation.kind === 'import' &&
        openedImport.current === operation.id &&
        imported &&
        useNavigationStore.getState().view === 'workspace' &&
        useNavigationStore.getState().activeProjectId === imported.projectId
      ) {
        if (revealPackageGuide(imported.projectId, imported.sessionId, dismiss)) return
        const layout = useWorkspaceTabs.getState().projects[imported.projectId]
        if (
          useSessionStore.getState().selectedSessionId === imported.sessionId &&
          layout?.conversation.active === sessionTab(imported.sessionId) &&
          !layout.conversationCollapsed
        ) {
          // A second navigation while the workspace mounts would replace the first import's guide.
          const pending = usePackageOperationStore.getState().pendingGuide
          if (
            pending?.projectId === imported.projectId &&
            pending.sessionId === imported.sessionId &&
            pending.isCurrent()
          ) {
            dismiss()
            return
          }
          const hasAttachments = hasImportedAttachments(imported.projectId, imported.sessionId)
          if (hasAttachments !== undefined) {
            if (hasAttachments) openPackageGuide(imported.projectId, imported.sessionId)
            dismiss()
            return
          }
        }
      }
      if (openPackageSession(operation)) dismiss()
    } catch (caught) {
      setError({
        id: errorId,
        message: caught instanceof Error ? caught.message : String(caught)
      })
    }
  }
  const notices = (
    <>
      {operation.importQueueFull ? (
        <div className="flex items-start gap-3">
          <Alert
            level="warning"
            variant="inline"
            className="min-w-0 flex-1"
            role="alert"
            description={t('Waiting list is full. Open remaining packages later.')}
          />
          <Button
            variant="ghost"
            size="sm"
            className="h-auto min-h-6 shrink-0 px-1 py-0"
            onClick={() =>
              void respond({ action: 'dismiss-queue-warning', operationId: operation.id })
            }
          >
            {t('Dismiss')}
          </Button>
        </div>
      ) : null}
      {operation.browserTransfers?.length ? (
        <div className="space-y-3">
          {operation.browserTransfers.map((transfer) => (
            <BrowserTransferRow
              key={transfer.id}
              transfer={transfer}
              onCancel={() =>
                respond({
                  action: 'cancel-browser-transfer',
                  operationId: operation.id,
                  transferId: transfer.id
                })
              }
            />
          ))}
          {operation.browserReceiptOnly && error ? (
            <Alert
              level="warning"
              variant="inline"
              role="alert"
              description={packageErrorText(error, t)}
            />
          ) : null}
        </div>
      ) : null}
      {operation.browserReceiptOnly &&
      sourceOperation?.cleanupPending &&
      !packageOperationActive(sourceOperation) ? (
        <Alert
          level="warning"
          variant="inline"
          role="status"
          title={sourceOperation.importFilename}
          description={t(
            'Some temporary files could not be removed. Retry cleanup without repeating the transfer.'
          )}
          actions={{
            primary: {
              label: t('Retry cleanup'),
              onClick: () =>
                void respond({ action: 'retry-cleanup', operationId: sourceOperation.id })
            }
          }}
        />
      ) : null}
    </>
  )
  return (
    <>
      <Dialog.Root
        key={dialog.revision}
        open={presentationOpen}
        onOpenChange={(value) => {
          if (!value && editingAttachments) cancelExportSelection()
          else setOpen(value)
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className={dialogOverlayClassName} />
          <Dialog.Content
            resizable={editingAttachments}
            resizeResetKey={operation.id}
            onInteractOutside={(event) => {
              if (confirmingDiscard) event.preventDefault()
            }}
            onEscapeKeyDown={(event) => {
              if (confirmingDiscard) {
                event.preventDefault()
                setDiscardAttachmentDraftFor(undefined)
                return
              }
              if (
                event.target instanceof HTMLElement &&
                (event.target.hasAttribute('data-attachment-category-editor') ||
                  event.target.hasAttribute('data-attachment-note-picker-open'))
              ) {
                event.preventDefault()
              }
            }}
            onOpenAutoFocus={(event) => {
              // Start at the task context; focusing the close control would open its tooltip.
              event.preventDefault()
              titleRef.current?.focus()
            }}
            className={dialogPanelClassName(
              'z-[51] flex flex-col overflow-hidden p-0',
              operation.kind === 'fork'
                ? 'max-h-[min(85svh,800px,var(--windows-content-max-height))] w-[min(560px,calc(100vw-2rem))]'
                : 'max-h-[var(--workflow-dialog-max-height)] transition-[height] duration-[220ms] ease-[cubic-bezier(0.2,0.8,0.2,1)] motion-reduce:transition-none',
              operation.kind === 'import' &&
                'top-[calc(var(--windows-content-center-y)-var(--workflow-dialog-max-height)/2)] -translate-y-0',
              editingAttachments
                ? '[--workflow-dialog-max-height:min(88svh,800px,var(--windows-content-max-height))] w-[min(1000px,calc(100vw-2rem))] data-[state=open]:zoom-in-100'
                : operation.kind !== 'fork' &&
                    '[--workflow-dialog-max-height:min(85svh,640px,var(--windows-content-max-height))] w-[min(640px,calc(100vw-2rem))]'
            )}
          >
            <WorkflowDialogLayout
              enabled={operation.kind !== 'fork'}
              stage={`${operation.id}:${selecting ? operation.progress.phase : active ? 'progress' : operation.state}`}
            >
              <div className={cn(dialogHeaderClassName, 'flex-col items-stretch gap-0')}>
                <div className="min-w-0 w-full space-y-1">
                  <div className="flex items-start gap-2">
                    <Dialog.Title
                      ref={titleRef}
                      tabIndex={-1}
                      className={cn(
                        dialogTitleClassName,
                        'min-w-0 flex-1 break-words py-0.5 text-base leading-6 outline-none'
                      )}
                    >
                      {title}
                    </Dialog.Title>
                    <div className="flex shrink-0 items-center gap-1">
                      <PackageImportQueue
                        key={operation.id}
                        operation={sourceOperation!}
                        onAction={respond}
                      />
                      <TooltipProvider delayDuration={200}>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              className={dialogCloseButtonClassName}
                              aria-label={canHideProgress ? t('Hide progress') : t('Dismiss')}
                              onClick={() => {
                                if (canHideProgress) setOpen(false)
                                else if (editingAttachments) cancelExportSelection()
                                else dismiss()
                              }}
                            >
                              <X className="size-4" aria-hidden="true" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>
                            {canHideProgress
                              ? t('Hide this window. The operation will continue.')
                              : t('Dismiss')}
                          </TooltipContent>
                        </Tooltip>
                      </TooltipProvider>
                    </div>
                  </div>
                  {operation.kind === 'import' && operation.importFilename ? (
                    <p
                      className="truncate text-sm text-muted-foreground"
                      title={operation.importFilename}
                    >
                      {operation.importFilename}
                    </p>
                  ) : null}
                  <Dialog.Description className={'sr-only'}>
                    {operation.kind === 'export'
                      ? t('Research history is always included.')
                      : operation.kind === 'fork'
                        ? t(
                            'Fork creates an independent Session with all branches and research data. No code runs automatically.'
                          )
                        : t('Import creates a new read-only Session. No code runs automatically.')}
                  </Dialog.Description>
                </div>
                {editingAttachments && (
                  <div
                    className={cn(
                      'grid transition-[grid-template-rows] duration-150 ease-out motion-reduce:transition-none',
                      showAttachmentSizeWarning ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'
                    )}
                  >
                    <div
                      className={cn(
                        'min-h-0 overflow-hidden',
                        !showAttachmentSizeWarning && 'invisible'
                      )}
                      inert={!showAttachmentSizeWarning}
                      aria-hidden={!showAttachmentSizeWarning || undefined}
                    >
                      <Alert
                        level="warning"
                        variant="card"
                        role="alert"
                        className="mt-2"
                        description={
                          <p className="text-status-warning-foreground dark:text-status-warning-dark-foreground">
                            {t(
                              'Attachments total {{size}}. Large packages may be harder to share.',
                              { size: `${(attachmentBytes / 1024 ** 2).toFixed(1)} MiB` }
                            )}
                          </p>
                        }
                        dismissLabel={t('Dismiss attachment size warning')}
                        onDismiss={() => {
                          titleRef.current?.focus({ preventScroll: true })
                          setAttachmentWarningDismissedFor(operation.id)
                        }}
                      />
                    </div>
                  </div>
                )}
              </div>
              {!selecting ? (
                <div
                  data-workflow-body
                  className={cn(
                    `${dialogBodyClassName} min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]`
                  )}
                >
                  <div
                    data-workflow-content
                    className={cn('space-y-4', active && operation.kind !== 'fork' && 'h-50')}
                  >
                    {notices}
                    {operation.browserReceiptOnly ? null : (
                      <>
                        {!(operation.state === 'failed' && operation.error) ? (
                          <div className="space-y-4">
                            <div className="flex items-start gap-3">
                              <div
                                className={`mt-0.5 flex size-6 shrink-0 items-center justify-center ${waiting ? 'text-status-warning-foreground dark:text-status-warning-dark-foreground' : 'text-primary'}`}
                              >
                                <OperationIcon
                                  className={`size-5 ${busy ? 'animate-spin motion-reduce:animate-none' : ''}`}
                                  aria-hidden="true"
                                />
                              </div>
                              <div className="min-w-0 flex-1 space-y-1.5">
                                <p role="status" className="text-base font-semibold leading-6">
                                  {status}
                                </p>
                                {description ? (
                                  <p
                                    className={cn(
                                      'text-sm leading-relaxed text-muted-foreground',
                                      operation.kind === 'import' && 'leading-5'
                                    )}
                                  >
                                    {description}
                                  </p>
                                ) : null}
                              </div>
                            </div>
                            <PackageProgressMeter operation={operation} />
                            {operation.state === 'succeeded' ? (
                              <PackageWebOmissions
                                omissions={
                                  operation.result?.webOmissions ??
                                  operation.summary?.webOmissions ??
                                  operation.importPreview?.webOmissions
                                }
                              />
                            ) : null}
                            {operation.state === 'succeeded' && operation.result?.filePath ? (
                              <p className="break-all text-sm text-muted-foreground">
                                {operation.result.filePath}
                              </p>
                            ) : null}
                            {operation.state === 'succeeded' && operation.result?.uploadedCase ? (
                              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/30 p-3">
                                <div className="min-w-0 flex-1 space-y-0.5">
                                  <p className="text-xs text-muted-foreground">{t('team case')}</p>
                                  <p className="break-words text-sm font-medium text-foreground">
                                    {operation.result.uploadedCase.name}
                                  </p>
                                </div>
                                <div className="flex items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1">
                                  <span className="text-xs text-muted-foreground">
                                    {t('Share code')}
                                  </span>
                                  <code
                                    data-testid="uploaded-team-case-code"
                                    className="font-mono text-sm font-semibold tracking-wider text-foreground"
                                  >
                                    {operation.result.uploadedCase.code}
                                  </code>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-xs"
                                    aria-label={t('Copy share code')}
                                    title={copiedUploadCode ? t('Copied') : t('Copy share code')}
                                    onClick={() =>
                                      copyUploadCode(operation.result!.uploadedCase!.code)
                                    }
                                  >
                                    {copiedUploadCode ? (
                                      <Check
                                        className="size-3.5 text-status-success-foreground dark:text-status-success-dark-foreground"
                                        aria-hidden="true"
                                      />
                                    ) : (
                                      <Copy className="size-3.5" aria-hidden="true" />
                                    )}
                                  </Button>
                                </div>
                              </div>
                            ) : null}
                            {operation.state === 'succeeded' &&
                            operation.kind === 'import' &&
                            (destinationName || operation.importTarget?.projectName) ? (
                              <p className="text-sm text-muted-foreground">
                                {t('Destination project')}:{' '}
                                {destinationName ?? operation.importTarget?.projectName}
                              </p>
                            ) : null}
                          </div>
                        ) : null}
                        {transferSettings}
                        {error || operation.error ? (
                          <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
                            <Alert
                              level="warning"
                              variant="inline"
                              className="min-w-0 flex-1 basis-64"
                              role="alert"
                              description={packageErrorText(error ?? operation.error, t)}
                            />
                            {operation.state === 'failed' && operation.kind !== 'export' ? (
                              <details className="min-w-0 pt-0.5 text-xs text-muted-foreground open:basis-full">
                                <summary className="w-fit cursor-pointer rounded-sm hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
                                  {t('Details')}
                                </summary>
                                <p className="mt-2">
                                  {t('Last stage: {{stage}}', {
                                    stage: operation.progress.importStage
                                      ? importStageLabel(operation.progress.importStage, t)
                                      : phase
                                  })}
                                </p>
                              </details>
                            ) : null}
                          </div>
                        ) : null}
                        {operation.sensitiveContent?.length ? (
                          <details className="border-t border-border pt-3 text-sm">
                            <summary className="w-fit cursor-pointer rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
                              {t('Sensitive-content evidence')}
                            </summary>
                            <pre className="mt-3 whitespace-pre-wrap rounded-md bg-muted/50 p-3 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
                              {operation.sensitiveContent
                                .map(({ location, context }) => {
                                  const source = location.startsWith('session.json')
                                    ? t('Conversation')
                                    : location.startsWith('records.json')
                                      ? t('Package contents')
                                      : location
                                  return [source, context].join('\n')
                                })
                                .join('\n\n')}
                            </pre>
                          </details>
                        ) : null}
                        {operation.sensitiveExportReview ? (
                          <div className="space-y-3 rounded-lg border border-border bg-status-warning-surface p-3 dark:bg-status-warning-dark-surface">
                            <p
                              id={`${riskId}-description`}
                              className="text-sm leading-5 text-foreground"
                            >
                              {t(
                                'This package may contain credentials or private information. Exporting anyway includes flagged content without redaction. Review the package before sharing.'
                              )}
                            </p>
                            {operation.sensitiveExportReview.destination ? (
                              <p className="break-all text-sm text-muted-foreground">
                                {operation.sensitiveExportReview.destination}
                              </p>
                            ) : null}
                            {canOverride ? (
                              <div className="flex items-start gap-2">
                                <input
                                  id={riskId}
                                  type="checkbox"
                                  className="mt-0.5 size-4 shrink-0 accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-50"
                                  aria-describedby={`${riskId}-description`}
                                  checked={riskAcceptedFor === operation.id}
                                  disabled={retrying}
                                  onChange={(event) =>
                                    setRiskAcceptedFor(
                                      event.target.checked ? operation.id : undefined
                                    )
                                  }
                                />
                                <Label htmlFor={riskId} className="min-w-0 text-sm leading-5">
                                  {t('I understand the risk and want to export anyway')}
                                </Label>
                              </div>
                            ) : (
                              <p className="text-sm text-foreground">
                                {t('Open Open-Science Desktop to review this export.')}
                              </p>
                            )}
                          </div>
                        ) : null}
                        {operation.cleanupPending && !active ? (
                          <Alert
                            level="warning"
                            variant="inline"
                            role="status"
                            description={t(
                              'Some temporary files could not be removed. Retry cleanup without repeating the transfer.'
                            )}
                          />
                        ) : null}
                      </>
                    )}
                  </div>
                </div>
              ) : operation.kind === 'import' ? (
                <PackageImportSelection
                  key={`${operation.id}:${operation.progress.phase}`}
                  operation={operation}
                  currentProjectId={useCaseSlug && awayFromHome ? currentProjectId : undefined}
                  notice={notices}
                  error={error}
                  onCancel={() => void respond({ action: 'cancel', operationId: operation.id })}
                  onContinue={async (target) =>
                    respond(
                      target
                        ? { action: 'select-project', operationId: operation.id, target }
                        : { action: 'confirm-import', operationId: operation.id }
                    )
                  }
                />
              ) : (
                <PackageFileSelection
                  key={operation.id}
                  operationId={operation.id}
                  attachmentDraft={operation.packageAttachmentDraft}
                  attachmentPreviewDialog={attachmentPreviewDialog}
                  files={operation.files ?? []}
                  summary={operation.summary}
                  defaultTitle={operation.sessionTitle ?? fallbackSessionTitle}
                  canUploadToTeam={canUploadToTeam}
                  initialTeamCase={teamCaseDraft}
                  openTeamCaseByDefault={retryTeamCaseUpload}
                  onAttachmentSizeChange={setAttachmentSize}
                  onAttachmentBusyChange={(busy) => {
                    setBusyAttachmentOperation((current) =>
                      busy ? operation.id : current === operation.id ? undefined : current
                    )
                  }}
                  notice={
                    <>
                      {notices}
                      {error || operation.error ? (
                        <Alert
                          level="warning"
                          variant="card"
                          role="alert"

                          description={packageErrorText(error ?? operation.error, t)}
                        />
                      ) : null}
                    </>
                  }
                  onCancel={cancelExportSelection}
                  onSelect={(
                    excludedStorageKeys,
                    includePdfNotes,
                    includeResearchFilms,
                    uploadTarget
                  ) => {
                    setTeamCaseDraft(
                      uploadTarget
                        ? { name: uploadTarget.name, description: uploadTarget.description }
                        : null
                    )
                    return respond({
                      action: 'select',
                      operationId: operation.id,
                      excludedStorageKeys,
                      includePdfNotes,
                      ...(includeResearchFilms ? { includeResearchFilms: true } : {}),
                      ...(uploadTarget ? { destination: 'org-case', orgCase: uploadTarget } : {})
                    })
                  }}
                >
                  {transferSettings}
                </PackageFileSelection>
              )}
              {!selecting ? (
                <div data-package-footer className={`${dialogFooterClassName} shrink-0 flex-wrap`}>
                  {(error || operation.error) &&
                  operation.state === 'failed' &&
                  !operation.cleanupPending &&
                  operation.kind === 'import' &&
                  operation.importRequestId ? (
                    <Button
                      variant="outline"
                      className="mr-auto h-auto min-h-8 max-w-full whitespace-normal text-left max-sm:w-full"
                      disabled={retrying}
                      onClick={() => void retry(true)}
                    >
                      {t('Choose another package')}
                    </Button>
                  ) : null}
                  {active && !operation.browserReceiptOnly ? (
                    <Button
                      variant="ghost"
                      className={dialogCancelButtonClassName}
                      disabled={operation.state === 'cancelling'}
                      onClick={() => void respond({ action: 'cancel', operationId: operation.id })}
                    >
                      {t('Cancel')}
                    </Button>
                  ) : null}
                  {!waiting ? (
                    <Button
                      variant={
                        active ? 'default' : operation.state === 'failed' ? 'ghost' : 'outline'
                      }
                      onClick={() => (active ? setOpen(false) : dismiss())}
                    >
                      {active ? t('Run in background') : t('Close')}
                    </Button>
                  ) : null}
                  {operation.cleanupPending && !active ? (
                    <Button
                      variant={operation.state === 'succeeded' ? 'secondary' : 'default'}
                      onClick={() =>
                        void respond({ action: 'retry-cleanup', operationId: operation.id })
                      }
                    >
                      {t('Retry cleanup')}
                    </Button>
                  ) : null}
                  {!active &&
                  !operation.cleanupPending &&
                  Boolean(operation.pendingImports?.length) ? (
                    <Button
                      variant="outline"
                      onClick={() =>
                        void respond({ action: 'next-import', operationId: operation.id })
                      }
                    >
                      {t('Open next package')}{' '}
                      <span className="tabular-nums">({operation.pendingImports?.length})</span>
                    </Button>
                  ) : null}
                  {operation.kind === 'export' &&
                  operation.state === 'succeeded' &&
                  operation.result?.filePath &&
                  isWeb ? (
                    <WebPackageDownloadButton
                      key={operation.result.filePath}
                      filePath={operation.result.filePath}
                    />
                  ) : null}
                  {/* A headless host has no desktop shell to reveal the staged path in. */}
                  {operation.state === 'succeeded' && operation.result?.filePath && !isWeb ? (
                    <Button
                      onClick={() => void respond({ action: 'reveal', operationId: operation.id })}
                    >
                      {t('Show in folder')}
                    </Button>
                  ) : null}
                  {operation.state === 'succeeded' && operation.result?.imported ? (
                    <Button onClick={() => void openImported()}>
                      {operation.kind === 'fork'
                        ? t('Open forked Session')
                        : t('Open imported Session')}
                    </Button>
                  ) : null}
                  {operation.state === 'failed' &&
                  !operation.exportBlocked &&
                  !operation.agent &&
                  !operation.cleanupPending &&
                  !operation.result?.recovery ? (
                    <Button
                      variant={canOverride ? 'outline' : 'default'}
                      disabled={retrying}
                      onClick={() => void retry()}
                    >
                      {t('Try again')}
                    </Button>
                  ) : null}
                  {canOverride ? (
                    <Button
                      disabled={retrying || riskAcceptedFor !== operation.id}
                      aria-busy={retrying}
                      onClick={() => void retry(false, true)}
                    >
                      {retrying ? (
                        <LoaderCircle
                          className="size-4 animate-spin motion-reduce:animate-none"
                          aria-hidden="true"
                        />
                      ) : null}
                      {t('Export anyway')}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </WorkflowDialogLayout>
            <ConfirmActionDialog
              open={confirmingDiscard}
              title={t('Discard changes?')}
              description={t('Some changes have not been saved.')}
              cancelLabel={t('Keep editing')}
              confirmLabel={t('Discard changes')}
              destructive
              onCancel={() => setDiscardAttachmentDraftFor(undefined)}
              onConfirm={() => {
                setDiscardAttachmentDraftFor(undefined)
                void respond({ action: 'cancel', operationId: operation.id })
              }}
              onCloseAutoFocus={(event) => {
                const trigger = discardTriggerRef.current
                discardTriggerRef.current = null
                if (!presentationOpen || !editingAttachments) return
                event.preventDefault()
                const focusTarget = trigger?.isConnected ? trigger : titleRef.current
                focusTarget?.focus({ preventScroll: true })
              }}
            />
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  )
}

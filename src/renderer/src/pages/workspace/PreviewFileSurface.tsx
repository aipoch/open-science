import { addPackageAttachmentToChat } from './project-file-mention-transfer'
import { parsePackageAttachmentPreviewPath } from '../../../../shared/package-attachment'
import { PdfExportProvider } from './pdf-annotations/PdfExportProvider'
import { useVersionHistoryPages } from './use-version-history-pages'
import { VersionHistoryLoadButton } from './VersionHistoryLoadButton'
import { PptxDraftFrame } from './previews/PptxDraftFrame'
import { PptxEditSurface } from './previews/PptxEditSurface'
import { usePptxDraft } from './previews/use-pptx-draft'
import { usePptxDraftPreview } from './previews/use-pptx-draft-preview'
import { usePptxEditSession } from './previews/use-pptx-edit-session'
import { PptxVersionCompare } from './previews/PptxVersionCompare'
import { PptxVersionHistory } from './previews/PptxVersionHistory'
import { unwrapProvenanceRead } from '../../../../shared/provenance-read-result'
import {
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  History,
  Eye,
  ExternalLink,
  FileDiff,
  FileWarning,
  GitBranch,
  Link2,
  Link2Off,
  Loader2,
  Maximize2,
  MoreHorizontal,
  Pencil,
  X
} from 'lucide-react'
import type { TFunction } from 'i18next'
import {
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { ActionMenuItems, ActionMenuProvider, ActionMenuTarget } from '@/components/action-menu'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { ConfirmActionDialog } from '@/components/ui/confirm-action-dialog'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { errorDetail } from '@/lib/error-detail'
import type { PreviewFileItem, PreviewFileViewState } from '@/stores/preview-workbench-contract'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import { useNavigationStore } from '@/stores/navigation-store'
import { useSearchMessageFocusStore } from '@/stores/search-message-focus-store'
import { useSessionStore } from '@/stores/session-store'
import { previewLeaveGuards } from '@/stores/preview-leave-guard'
import type { ArtifactLineageProvenance } from '../../../../shared/artifact-provenance'
import {
  MANAGED_TEXT_EDIT_EXTENSIONS,
  type ManagedFileVersionDescriptor,
  type ManagedFileVersionErrorCode,
  type ManagedFileVersionInspectResult,
  type ManagedFileVersionSaveTextEditRequest
} from '../../../../shared/managed-file-versions'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'

import { ExtensionPreservingFileName } from './ExtensionPreservingFileName'
import { FileTypeIcon } from './file-type-icon'
import {
  LocalFileActionAlert,
  LocalFileHeaderActions,
  type LocalFileActionFailure,
  type SaveAsArtifactState
} from './LocalFileHeaderActions'
import { ManagedFileDownloadButton } from './ManagedFileDownloadButton'
import { ProjectFileMentionButton } from './ProjectFileMentionButton'
import type { ProjectFileMentionTarget } from './project-file-mention'
import {
  useManagedFileDownload,
  type ManagedFileDownloadController
} from './use-managed-file-download'
import {
  resolvePdfContextTarget,
  usePdfContextAction,
  PreviewPdfOwnerContext,
  type PdfContextAction
} from './use-pdf-context-action'
import {
  createProjectFileResolveRequest,
  createPreviewFileItemForArtifactVersion,
  createPreviewFileItemForManagedVersion,
  refreshPreviewFileItemFromProjectFile,
  resolveArtifactVersionDescriptor
} from './preview-file-item'
import {
  PackageAttachmentArchivePreview,
  PackageAttachmentPreviewStatus
} from './previews/PackageAttachmentArchivePreview'
import { PreviewFileContent } from './previews/PreviewFileContent'
import { PreviewFallbackCard, PreviewLoadingContent } from './previews/PreviewFallback'
import { PreviewRuntimeBoundary } from './previews/preview-runtime'
import { usePackageAttachmentPreview } from './previews/use-package-attachment-preview'
import { getFileExtension, isLocalFilmPreview } from './preview-support'
import type { PreviewDownloadVersionContext } from './previews/preview-runtime-context'
import type {
  ActivePdfTranslation,
  PreviewImageEditAction,
  PreviewInteractionPort
} from './previews/preview-types'
import { ArtifactProvenancePanel } from './ArtifactProvenancePanel'
import { ManagedVersionDiffError } from './ManagedVersionDiffError'
import { PreviewProvenanceSplit } from './PreviewProvenanceSplit'
import { ManagedVersionDiffContent } from './ManagedVersionDiffContent'
import { PreviewActionMenuAdapterProvider } from './preview-actions/preview-action-adapter'
import { BrowserFileContext, type BrowserFileControls } from './previews/browser-file-context'
import { usePreviewActions } from './preview-actions/preview-action-hooks'
import {
  LOCAL_PREVIEW_MENU_RECIPE,
  MANAGED_PDF_PREVIEW_MENU_RECIPE,
  PACKAGE_ATTACHMENT_PREVIEW_MENU_RECIPE,
  MANAGED_PREVIEW_MENU_RECIPE,
  PREVIEW_CAPABILITY_CATALOG,
  shouldHandlePreviewContextMenu,
  type PreviewActionBindings,
  type PreviewCapabilityId
} from './preview-actions/preview-action-model'
import { useManagedVersionWorkflow, type ManagedVersionMode } from './useManagedVersionWorkflow'

type PreviewFileSurfaceProps = PreviewInteractionPort & {
  item: PreviewFileItem
  allowAddToChat?: boolean
  allowReadingContext?: boolean
  onReadWithAgent?: (item: PreviewFileItem) => void
  onPdfPageCountChange?: (pageCount: number | undefined) => void
  contentKey?: string
  renderContent?: boolean
  tooltipClassName?: string
  actionMenuContentClassName?: string
  onClose: () => void
  onOpenFullScreen?: () => void
  onOpenProvenance?: () => void
  onViewInContextNavigate?: () => void
  onReload?: () => void
  onPdfContextError?: (message: string | null) => void
  provenanceEntry?: 'menu' | 'leading' | 'trailing'
  leaveGuardScope?: string
  workbenchConnected?: boolean
  retryResolutionEnabled?: boolean
  onItemChange?: (item: PreviewFileItem) => void
}

type LineageLoadState =
  | { key: string; phase: 'loading' | 'error' }
  | { key: string; phase: 'loaded'; value?: ArtifactLineageProvenance }

const hasManagedTextEditExtension = (filename: string): boolean => {
  const extensionIndex = filename.lastIndexOf('.')
  if (extensionIndex <= 0 || extensionIndex === filename.length - 1) return false
  return MANAGED_TEXT_EDIT_EXTENSIONS.has(filename.slice(extensionIndex + 1).toLowerCase())
}

type PreviewFileSurfaceHandle = {
  requestLeave: (action: () => boolean | void) => boolean
}

const previewHeaderActionClassName = 'text-text-000 hover:text-text-000'

const managedSaveErrorMessage = (code: ManagedFileVersionErrorCode, t: TFunction): string => {
  switch (code) {
    case 'STORAGE_UNAVAILABLE':
      return t('File storage is unavailable. Check the storage location and try again.')
    case 'PERMISSION_DENIED':
      return t('Open-Science does not have permission to save this file.')
    case 'OUT_OF_SPACE':
      return t('There is not enough storage space to save this file.')
    // The file operator and service use different integrity codes for the same recovery action.
    case 'INTEGRITY_FAILED':
    case 'CONTENT_INTEGRITY_FAILED':
      return t('The file could not be verified after saving. Reopen it and try again.')
    case 'VERSION_CONFLICT':
      return t('The file changed before your edit could be saved. Reopen it and try again.')
    default:
      return t('Changes could not be saved.')
  }
}

const PreviewProvenanceButton = ({
  item,
  onOpenProvenance,
  tooltipClassName
}: {
  item: PreviewFileItem
  onOpenProvenance: () => void
  tooltipClassName?: string
}): React.JSX.Element => {
  const { t } = useTranslation()

  return (
    <TooltipProvider>
      <Tooltip>
        {/* The preview dialog auto-focuses this first header button on open, and Radix opens
            tooltips on any focus — only real keyboard focus (":focus-visible") may open it. */}
        <TooltipTrigger
          asChild
          onFocus={(event) => {
            if (!event.currentTarget.matches(':focus-visible')) {
              event.preventDefault()
            }
          }}
        >
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className={previewHeaderActionClassName}
            aria-label={t('Open Provenance for {{title}}', { title: item.title })}
            onClick={onOpenProvenance}
          >
            <GitBranch aria-hidden="true" />
          </Button>
        </TooltipTrigger>
        <TooltipContent className={tooltipClassName}>{t('Provenance')}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

const PreviewViewInContextButton = ({
  item,
  onViewInContext,
  disabled,
  tooltipClassName
}: {
  item: PreviewFileItem
  onViewInContext: () => void
  disabled: boolean
  tooltipClassName?: string
}): React.JSX.Element => {
  const { t } = useTranslation()

  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className={previewHeaderActionClassName}
              disabled={disabled}
              aria-label={t('View in context for {{title}}', { title: item.title })}
              onClick={onViewInContext}
            >
              <Eye aria-hidden="true" />
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent className={tooltipClassName}>
          {disabled ? t('Source conversation is archived') : t('View in context')}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

// The optional callback makes the maximize action available only in the compact workbench panel;
// the dialog reuses this header without exposing a nested full-screen action.
const BrowserFileActions = ({
  item,
  source
}: {
  item: PreviewFileItem
  source: boolean
}): React.JSX.Element => {
  const { t } = useTranslation()
  const actions = usePreviewActions()
  const download = actions.entries.find(
    (entry) => entry.kind === 'action' && entry.action === 'download'
  )
  const kind = item.source ?? 'artifact'
  return (
    <>
      {!source &&
        item.managedFileId &&
        item.projectId &&
        (kind === 'artifact' || kind === 'upload') && (
          <ProjectFileMentionButton
            target={{
              id: item.managedFileId,
              source: kind,
              sourceFileId: item.managedFileId,
              projectId: item.projectId,
              name: item.name,
              path: item.path,
              versionId: item.selectedVersionId,
              mimeType: item.mimeType
            }}
          />
        )}
      {download?.kind === 'action' && (
        <Button
          size="icon-xs"
          variant="ghost"
          disabled={download.disabled}
          aria-label={t('Download original')}
          title={t('Download original')}
          onClick={() => void actions.execute('download')}
        >
          <Download />
        </Button>
      )}
    </>
  )
}

const BrowserVersions = ({
  versions,
  current,
  select,
  more
}: {
  versions: { id: string; versionNumber: number }[]
  current?: string
  select: (id: string) => void
  more: React.ReactNode
}): React.JSX.Element | null => {
  const { t } = useTranslation()
  const index = versions.findIndex((version) => version.id === current)
  if (index < 0 || versions.length < 2) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={t('Versions')}
          title={`${t('Versions')} · v${versions[index].versionNumber}`}
        >
          <History />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="z-modal max-h-72 overflow-y-auto">
        <DropdownMenuItem disabled={!index} onSelect={() => select(versions[index - 1].id)}>
          {t('Previous file version')}
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={index === versions.length - 1}
          onSelect={() => select(versions[index + 1].id)}
        >
          {t('Next file version')}
        </DropdownMenuItem>
        {versions
          .slice()
          .reverse()
          .map((v) => (
            <DropdownMenuItem key={v.id} disabled={current === v.id} onSelect={() => select(v.id)}>
              v{v.versionNumber}
              {current === v.id && <Check />}
            </DropdownMenuItem>
          ))}
        {more}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const PreviewFileHeader = ({
  item,
  onClose,
  onOpenFullScreen,
  onOpenProvenance,
  onViewInContext,
  viewInContextDisabled,
  onReload,
  provenanceEntry = 'menu',
  tooltipClassName,
  managedControls,
  attachmentStatus,
  managedControlsOnly = false,
  checkingVersion,
  downloadVersionContext,
  pdfContextAction,
  saveAsArtifactState,
  managedDownload,
  imageEditorVersionId,
  imageEditAction
}: Pick<
  PreviewFileSurfaceProps,
  | 'item'
  | 'onClose'
  | 'onOpenFullScreen'
  | 'onOpenProvenance'
  | 'onReload'
  | 'provenanceEntry'
  | 'tooltipClassName'
> & {
  onViewInContext?: () => void
  viewInContextDisabled?: boolean
  managedControls?: React.ReactNode
  attachmentStatus?: React.ReactNode
  checkingVersion: boolean
  managedControlsOnly?: boolean
  downloadVersionContext?: PreviewDownloadVersionContext
  pdfContextAction?: PdfContextAction
  saveAsArtifactState: SaveAsArtifactState
  managedDownload: ManagedFileDownloadController
  imageEditorVersionId?: string
  imageEditAction?: PreviewImageEditAction
}): React.JSX.Element => {
  const { t } = useTranslation()
  const previewActions = usePreviewActions()
  // The header overflow stays scoped to provenance/context while the content menu owns the full
  // capability recipe, including download, full-screen, and close.
  const provenanceActionEntry = previewActions.entries.find(
    (entry) => entry.kind === 'action' && entry.action === 'provenance'
  )
  const viewInContextEntry = previewActions.entries.find(
    (entry) => entry.kind === 'action' && entry.action === 'view-in-context'
  )
  const openInBrowserEntry = previewActions.entries.find(
    (entry): entry is Extract<(typeof previewActions.entries)[number], { kind: 'action' }> =>
      entry.kind === 'action' && entry.action === 'open-in-browser'
  )
  const managedMenuEntries = [
    ...(provenanceActionEntry ? [provenanceActionEntry] : []),
    ...(provenanceActionEntry && viewInContextEntry ? [{ kind: 'separator' as const }] : []),
    ...(viewInContextEntry ? [viewInContextEntry] : [])
  ]
  // Managed artifact/upload previews can be mentioned in the chat straight from the open surface;
  // local and literature previews carry no managed identity and never offer the action. An omitted
  // source is the artifact default the preview projection uses for generated files.
  const mentionVersionId = imageEditorVersionId ?? item.selectedVersionId
  const mentionTarget = useMemo<ProjectFileMentionTarget | undefined>(() => {
    const source = item.source ?? 'artifact'
    if (!item.projectId || !item.managedFileId || (source !== 'artifact' && source !== 'upload')) {
      return undefined
    }
    return {
      id: item.managedFileId,
      source,
      sourceFileId: item.managedFileId,
      projectId: item.projectId,
      name: item.name,
      path: item.path,
      ...(mentionVersionId ? { versionId: mentionVersionId } : {}),
      ...(item.mimeType ? { mimeType: item.mimeType } : {})
    }
  }, [
    item.managedFileId,
    item.mimeType,
    item.name,
    item.path,
    item.projectId,
    item.source,
    mentionVersionId
  ])

  return (
    <header
      data-testid="preview-card-header"
      className={`flex shrink-0 items-center gap-1 border-b border-border-300/50 px-2 ${
        // The local header carries the file path on a second line, so it grows past one row.
        attachmentStatus
          ? 'flex-wrap pt-1 pb-2'
          : item.source === 'local'
            ? 'min-h-8 py-0.5'
            : 'h-8'
      }`}
    >
      {!managedControlsOnly && onOpenProvenance && provenanceEntry === 'leading' ? (
        <PreviewProvenanceButton
          item={item}
          onOpenProvenance={onOpenProvenance}
          tooltipClassName={tooltipClassName}
        />
      ) : null}
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <span className="flex min-w-0 flex-1 items-center gap-1.5 text-[12px] font-medium text-text-000">
              {checkingVersion ? (
                <span
                  role="status"
                  className="inline-flex size-5 shrink-0 items-center justify-center"
                >
                  <Loader2
                    aria-hidden="true"
                    className="size-4 text-text-200 motion-safe:animate-spin"
                  />
                  <span className="sr-only">{t('Checking version…')}</span>
                </span>
              ) : (
                <FileTypeIcon name={item.name} mimeType={item.mimeType} />
              )}
              <span className="min-w-0 flex-1">
                <ExtensionPreservingFileName name={item.name} className="flex-1" />
                {item.source === 'local' ? (
                  <span
                    data-testid="local-file-path"
                    className="flex min-w-0 items-center gap-1 text-[10px] font-normal leading-tight text-text-100"
                  >
                    <span className="shrink-0 rounded-full bg-muted px-1.5 py-px">
                      {t('This computer')}
                    </span>
                    <span className="truncate">{item.path}</span>
                  </span>
                ) : null}
              </span>
            </span>
          </TooltipTrigger>
          <TooltipContent className={tooltipClassName}>
            {item.source === 'local' ? item.path : item.title}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
      {!managedControlsOnly && pdfContextAction ? (
        pdfContextAction.active ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="pdf-context-status"
                className="rounded-full bg-primary/10 px-2 text-[11px] font-medium text-primary hover:bg-primary/15 hover:text-primary"
                aria-live="polite"
              >
                {pdfContextAction.pending ? (
                  <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                ) : (
                  <Link2 className="size-3" aria-hidden="true" />
                )}
                {t('In session context')}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="z-[70] min-w-36">
              <DropdownMenuItem disabled={pdfContextAction.pending} onSelect={pdfContextAction.run}>
                <Link2Off className="mr-2 size-4" aria-hidden="true" />
                {pdfContextAction.label}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-flex">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    data-testid="pdf-context-action"
                    className="rounded-full px-2 text-[11px] font-medium text-primary hover:bg-surface-control-hover hover:text-primary"
                    disabled={pdfContextAction.pending || pdfContextAction.disabled}
                    onClick={pdfContextAction.run}
                  >
                    {pdfContextAction.pending ? (
                      <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                    ) : (
                      <BookOpen className="size-3" aria-hidden="true" />
                    )}
                    {pdfContextAction.label}
                  </Button>
                </span>
              </TooltipTrigger>
              {pdfContextAction.disabled ? (
                <TooltipContent className={tooltipClassName}>
                  {`${pdfContextAction.label} (${t('Unavailable')})`}
                </TooltipContent>
              ) : null}
            </Tooltip>
          </TooltipProvider>
        )
      ) : null}
      {/* A local file has no managed provenance or origin Session, so it takes the reload/copy/open
        actions in place of the whole managed action row. */}
      {item.source === 'local' ? (
        <LocalFileHeaderActions
          path={item.path}
          name={item.name}
          saveAsArtifactState={saveAsArtifactState}
          onReload={onReload}
          tooltipClassName={tooltipClassName}
        />
      ) : (
        <>
          {managedControls}
          {!managedControlsOnly ? (
            <>
              {onOpenProvenance && provenanceEntry === 'trailing' ? (
                <PreviewProvenanceButton
                  item={item}
                  onOpenProvenance={onOpenProvenance}
                  tooltipClassName={tooltipClassName}
                />
              ) : null}
              {onViewInContext && provenanceEntry === 'trailing' ? (
                <PreviewViewInContextButton
                  item={item}
                  onViewInContext={onViewInContext}
                  disabled={viewInContextDisabled ?? false}
                  tooltipClassName={tooltipClassName}
                />
              ) : null}
              {openInBrowserEntry ? (
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        className={previewHeaderActionClassName}
                        disabled={openInBrowserEntry.disabled}
                        aria-label={t('Open in browser')}
                        onFocus={(event) => {
                          if (!event.currentTarget.matches(':focus-visible')) event.preventDefault()
                        }}
                        onClick={() => void previewActions.execute('open-in-browser')}
                      >
                        <ExternalLink aria-hidden="true" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent className={tooltipClassName}>
                      {t('Open in browser')}
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              ) : null}
              {imageEditAction ? (
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        data-testid="preview-edit-image"
                        className={`${previewHeaderActionClassName} motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95 motion-safe:duration-200 motion-reduce:animate-none`}
                        disabled={imageEditAction.disabled}
                        aria-label={t('Edit image')}
                        onFocus={(event) => {
                          if (!event.currentTarget.matches(':focus-visible')) event.preventDefault()
                        }}
                        onClick={imageEditAction.execute}
                      >
                        <Pencil aria-hidden="true" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent className={tooltipClassName}>{t('Edit image')}</TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              ) : null}
              {item.source !== 'packageAttachment' && (
                <ManagedFileDownloadButton
                  source={item.source ?? 'artifact'}
                  path={item.path}
                  versionId={item.selectedVersionId}
                  {...(item.projectId && item.managedFileId
                    ? {
                        projectId: item.projectId,
                        fileId: item.managedFileId,
                        ...(downloadVersionContext ??
                          (item.selectedVersionId ? { versionId: item.selectedVersionId } : {}))
                      }
                    : {})}
                  suggestedName={item.name}
                  download={managedDownload}
                  downloadSelectedVersion={Boolean(imageEditorVersionId)}
                  tone="strong"
                  className="bg-transparent shadow-none"
                />
              )}
              {mentionTarget ? (
                <ProjectFileMentionButton
                  target={mentionTarget}
                  tooltipClassName={tooltipClassName}
                  onMentioned={onClose}
                />
              ) : null}
              {item.originSession?.state === 'deleted' ? (
                <span
                  data-testid="deleted-origin-session"
                  className="shrink-0 rounded bg-status-warning-surface dark:bg-status-warning-dark-surface px-1.5 py-0.5 text-[10px] text-status-warning-foreground dark:text-status-warning-dark-foreground"
                >
                  {t('Source session deleted')}
                </span>
              ) : null}
              {provenanceEntry === 'menu' && managedMenuEntries.length > 0 ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className={previewHeaderActionClassName}
                      aria-label={t('File actions for {{title}}', { title: item.title })}
                    >
                      <MoreHorizontal aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="z-[70] min-w-36">
                    <ActionMenuItems
                      entries={managedMenuEntries}
                      onSelect={previewActions.execute}
                      compact={false}
                      renderLabel={(entry, translatedLabel) =>
                        entry.action === 'view-in-context' && viewInContextDisabled
                          ? `${translatedLabel} (${t('Source conversation is archived')})`
                          : translatedLabel
                      }
                    />
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </>
          ) : null}
        </>
      )}
      {!managedControlsOnly && onOpenFullScreen ? (
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className={previewHeaderActionClassName}
                aria-label={t('Open full screen preview of {{title}}', { title: item.title })}
                onClick={onOpenFullScreen}
              >
                <Maximize2 aria-hidden="true" />
              </Button>
            </TooltipTrigger>
            <TooltipContent className={tooltipClassName}>
              {t('Open full screen preview')}
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      ) : null}
      {!managedControlsOnly ? (
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className={previewHeaderActionClassName}
                aria-label={t('Close preview of {{title}}', { title: item.title })}
                onClick={onClose}
              >
                <X aria-hidden="true" />
              </Button>
            </TooltipTrigger>
            <TooltipContent className={tooltipClassName}>
              {t('Close preview of {{title}}', { title: item.title })}
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      ) : null}
      {attachmentStatus}
    </header>
  )
}

const ArtifactVersionNavigation = ({
  lineage,
  selectedVersionId,
  onSelect
}: {
  lineage: ArtifactLineageProvenance
  selectedVersionId: string | undefined
  onSelect: (versionId: string) => void
}): React.JSX.Element | null => {
  const { t } = useTranslation()
  const selectedIndex = lineage.versions.findIndex(
    (version) => version.versionId === selectedVersionId
  )
  const selected = resolveArtifactVersionDescriptor(lineage, selectedVersionId)
  if (!selected) return null

  return (
    <div
      data-testid="artifact-preview-version-navigation"
      className="flex h-9 shrink-0 items-center gap-2 border-b border-border-300/60 px-2"
    >
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={t('Previous Artifact version')}
        disabled={selectedIndex <= 0 && !lineage.previousVersion}
        onClick={() => {
          const versionId = (
            selectedIndex > 0 ? lineage.versions[selectedIndex - 1] : lineage.previousVersion
          )?.versionId
          if (versionId) onSelect(versionId)
        }}
      >
        <ChevronLeft aria-hidden="true" />
      </Button>
      <span className="text-xs font-medium text-text-100">v{selected.versionNumber}</span>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={t('Next Artifact version')}
        disabled={
          (selectedIndex < 0 || selectedIndex >= lineage.versions.length - 1) &&
          !lineage.nextVersion
        }
        onClick={() => {
          const versionId = (
            selectedIndex >= 0
              ? (lineage.versions[selectedIndex + 1] ?? lineage.nextVersion)
              : lineage.nextVersion
          )?.versionId
          if (versionId) onSelect(versionId)
        }}
      >
        <ChevronRight aria-hidden="true" />
      </Button>
    </div>
  )
}

const ManagedVersionNavigation = ({
  inspect,
  onSelect
}: {
  inspect: ManagedFileVersionInspectResult
  onSelect: (versionId: string) => void
}): React.JSX.Element => {
  const { t } = useTranslation()
  const selectedIndex = inspect.versions.findIndex(
    (version) => version.id === inspect.selectedVersionId
  )
  return (
    <div
      data-testid="managed-preview-version-navigation"
      className="flex h-9 shrink-0 items-center gap-2 border-b border-border-300/60 px-2"
    >
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={t('Previous file version')}
        disabled={selectedIndex <= 0 && !inspect.previousVersion}
        onClick={() => {
          const id = (
            selectedIndex > 0 ? inspect.versions[selectedIndex - 1] : inspect.previousVersion
          )?.id
          if (id) onSelect(id)
        }}
      >
        <ChevronLeft aria-hidden="true" />
      </Button>
      <span className="min-w-8 text-center text-xs font-medium text-text-000">
        v{inspect.selectedVersion?.versionNumber ?? inspect.versions[selectedIndex]?.versionNumber}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={t('Next file version')}
        disabled={
          (selectedIndex < 0 || selectedIndex >= inspect.versions.length - 1) &&
          !inspect.nextVersion
        }
        onClick={() => {
          const id = (
            selectedIndex >= 0
              ? (inspect.versions[selectedIndex + 1] ?? inspect.nextVersion)
              : inspect.nextVersion
          )?.id
          if (id) onSelect(id)
        }}
      >
        <ChevronRight aria-hidden="true" />
      </Button>
    </div>
  )
}

// The content slot is shared by both presentations so every supported file type follows the same
// renderer path. Callers can temporarily suppress it while another surface owns the preview.
const PreviewFileSurfaceContent = forwardRef<PreviewFileSurfaceHandle, PreviewFileSurfaceProps>(
  (
    {
      item,
      allowAddToChat = true,
      allowReadingContext = true,
      onReadWithAgent,
      onPdfPageCountChange,
      contentKey,
      renderContent = true,
      tooltipClassName,
      actionMenuContentClassName,
      onClose,
      onOpenFullScreen,
      onViewInContextNavigate,
      provenanceEntry = 'menu',
      leaveGuardScope,
      workbenchConnected = false,
      retryResolutionEnabled = true,
      imageEditPresentation,
      onItemChange,
      activeAnnotations,
      onAddAnnotation,
      onUpdateAnnotationNote,
      onRemoveAnnotation,
      onUndoAnnotation,
      onRedoAnnotation,
      onAnnotationError,
      onPdfContextError,
      onLinkReadingContext,
      onUnlinkReadingContext
    },
    ref
  ): React.JSX.Element => {
    const { t } = useTranslation()
    const [provenanceTarget, setProvenanceTarget] = useState<{
      surfaceKey: string
      initialTab?: 'sources'
    }>()
    const surfaceRef = useRef<HTMLDivElement>(null)
    const [widePreview, setWidePreview] = useState(false)
    const [dismissedProvenanceKey, setDismissedProvenanceKey] = useState<string>()
    useLayoutEffect(() => {
      const surface = surfaceRef.current
      if (!surface) return
      const updateWidth = (width: number): void => {
        // Match the Notebook Variables breakpoint, using the preview's width, not the window.
        const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
        setWidePreview(width >= 55 * rem)
      }
      updateWidth(surface.getBoundingClientRect().width)
      const observer = new ResizeObserver(([entry]) => {
        if (entry) updateWidth(entry.contentRect.width)
      })
      observer.observe(surface)
      return () => observer.disconnect()
    }, [])
    // Bumping this token remounts the content tree so a local file is re-read from disk.
    const [reloadToken, setReloadToken] = useState(0)
    const [copied, setCopied] = useState(false)
    const [saveAsArtifactState, setSaveAsArtifactState] = useState<SaveAsArtifactState>('idle')
    const [localActionFailure, setLocalActionFailure] = useState<LocalFileActionFailure>()
    const [attachmentActionFailed, setAttachmentActionFailed] = useState(false)
    const copiedTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
    const contextMenuComposerFocusRequestedRef = useRef(false)
    const [versionOverride, setVersionOverride] = useState<{
      key: string
      item: PreviewFileItem
    }>()
    const [lineageLoadState, setLineageLoadState] = useState<LineageLoadState>()
    const [lineageRetryToken, setLineageRetryToken] = useState(0)
    const [mode, setMode] = useState<ManagedVersionMode>('view')
    const [draft, setDraft] = useState('')
    const [editBaseline, setEditBaseline] = useState<{
      text: string
      expectedHeadVersionId: string
      basedOnVersionId: string
      item: PreviewFileItem
    }>()
    const [saving, setSaving] = useState(false)
    const [editError, setEditError] = useState<string>()
    const [conflictHead, setConflictHead] = useState<ManagedFileVersionDescriptor>()
    const [activePdfTranslation, setActivePdfTranslation] = useState<ActivePdfTranslation>()
    const [pendingTranslationLeave, setPendingTranslationLeave] = useState<() => boolean | void>()
    const reportPdfTranslation = useCallback((translation: ActivePdfTranslation | undefined) => {
      setActivePdfTranslation(translation)
      if (!translation) setPendingTranslationLeave(undefined)
    }, [])
    const [pendingLeaveAction, setPendingLeaveAction] = useState<() => boolean | void>()
    const saveGenerationRef = useRef(0)
    const pendingSaveRef = useRef<ManagedFileVersionSaveTextEditRequest | undefined>(undefined)
    const acceptedIdentityTransitionRef = useRef<string | undefined>(undefined)
    const mountedRef = useRef(false)
    const retryGenerationRef = useRef(0)
    const retryInFlightRef = useRef<{ generation: number; operation: Promise<void> } | undefined>(
      undefined
    )
    const activeProjectId = usePreviewWorkbenchStore((state) => state.activeProjectId)
    const storedItem = usePreviewWorkbenchStore((state) =>
      workbenchConnected
        ? state.items.find(
            (candidate) =>
              candidate.type === 'file' &&
              candidate.id === item.id &&
              candidate.projectId === (item.projectId ?? activeProjectId)
          )
        : undefined
    )
    const sourceItem = storedItem?.type === 'file' ? storedItem : item
    // Managed paths advance with the head; only logical file/selection changes discard a draft.
    const itemIdentityKey = `${sourceItem.projectId ?? ''}:${sourceItem.source ?? 'artifact'}:${sourceItem.id}:${sourceItem.managedFileId ?? ''}:${sourceItem.artifactId ?? ''}:${sourceItem.selectedVersionId ?? ''}:${sourceItem.managedFileId ? '' : sourceItem.path}`
    const previewItem = versionOverride?.key === itemIdentityKey ? versionOverride.item : sourceItem
    const projectId = previewItem.projectId ?? activeProjectId
    const pdfOwner = useContext(PreviewPdfOwnerContext)
    const previewIdentityKey = `${previewItem.projectId ?? ''}:${previewItem.source ?? 'artifact'}:${previewItem.id}:${previewItem.managedFileId ?? ''}:${previewItem.artifactId ?? ''}:${previewItem.selectedVersionId ?? ''}:${previewItem.path}`
    const managedWorkflow = useManagedVersionWorkflow({
      item: previewItem,
      sourceItem,
      projectId,
      stagedUploadIds: pdfOwner === null ? [] : pdfOwner?.stagedUploadIds,
      mode,
      setMode,
      t
    })
    const {
      identity: managedIdentity,
      inspect: managedInspect,
      navigationInspect: managedNavigationInspect,
      controlsInspect: managedControlsInspect
    } = managedWorkflow
    const metadataRequestKey = managedIdentity
      ? `${managedIdentity.source}:${managedIdentity.projectId ?? ''}:${managedIdentity.fileId}:${previewItem.selectedVersionId ?? ''}`
      : undefined
    const [metadataResolution, setMetadataResolution] = useState<{
      requestKey: string
      storageKey?: string
    }>()
    useEffect(() => {
      if (
        !managedIdentity ||
        !managedWorkflow.inspectError ||
        typeof window.api.managedFileVersions.resolveMetadata !== 'function'
      ) {
        return
      }
      let active = true
      void window.api.managedFileVersions
        .resolveMetadata({
          ...managedIdentity,
          ...(previewItem.selectedVersionId ? { versionId: previewItem.selectedVersionId } : {})
        })
        .then((result) => {
          if (active) {
            setMetadataResolution({
              requestKey: metadataRequestKey!,
              ...(result.ok ? { storageKey: result.value.storageKey } : {})
            })
          }
        })
        .catch(() => {
          if (active) setMetadataResolution({ requestKey: metadataRequestKey! })
        })
      return () => {
        active = false
      }
    }, [
      managedIdentity,
      managedWorkflow.inspectError,
      metadataRequestKey,
      previewItem.selectedVersionId
    ])
    const excludedByPackage = useSessionStore((state) => {
      const session = state.sessions.find((candidate) => candidate.id === previewItem.sessionId)
      const storageKey =
        metadataResolution?.requestKey === metadataRequestKey
          ? metadataResolution?.storageKey
          : undefined
      const packageOrigin = session?.packageOrigin ?? session?.forkOrigin
      return Boolean(
        managedWorkflow.inspectError &&
        storageKey &&
        packageOrigin?.excludedFiles?.some((file) => file.storageKey === storageKey)
      )
    })
    // Remount resource-owning renderers when the confirmed selection advances. Historical
    // selections keep their lease, and pending inspections retain the last confirmed content.
    const previewContentKey = JSON.stringify([
      previewItem.format === 'html' && previewItem.managedFileId ? itemIdentityKey : contentKey,
      previewItem.selectedVersionId ?? managedNavigationInspect?.selectedVersionId,
      reloadToken
    ])
    // Managed files accept annotations only after inspection confirms the logical DB head.
    const pptxSession = usePptxEditSession({
      identity: managedIdentity,
      baseVersionId: managedInspect?.selectedVersionId,
      headVersionId: managedInspect?.headVersionId
    })
    const [pptxEditing, setPptxEditing] = useState(false)
    const canEditPptx =
      previewItem.format === 'presentation' &&
      managedIdentity !== undefined &&
      managedInspect !== undefined &&
      window.api.pptxEdit !== undefined
    const pptxDraft = usePptxDraft(canEditPptx ? managedIdentity : undefined)
    const [reviewedDraftId, setReviewedDraftId] = useState<string>()
    const [pptxRebaseFailedFor, setPptxRebaseFailedFor] = useState<string>()
    const [pptxCompareState, setPptxCompare] = useState<{
      surfaceKey: string
      base: ManagedFileVersionDescriptor
      target: ManagedFileVersionDescriptor
    }>()
    const reviewingDraft = pptxDraft.draft !== null && pptxDraft.draft.draftId === reviewedDraftId
    const pptxDraftPreview = usePptxDraftPreview(managedIdentity, pptxDraft.draft, reviewingDraft)
    const annotationVersionPending = managedIdentity !== undefined && managedInspect === undefined
    const annotationBlockedByHistoricalVersion =
      managedNavigationInspect !== undefined &&
      managedNavigationInspect.selectedVersionId !== managedNavigationInspect.headVersionId
    const surfaceKey = item.id
    const pptxCompare =
      canEditPptx && mode === 'view' && pptxCompareState?.surfaceKey === surfaceKey
        ? pptxCompareState
        : undefined
    const [imageEditorSelection, setImageEditorSelection] = useState<{
      key: string
      item: PreviewFileItem
    }>()
    const reportImageEditorVersion = useCallback(
      (version: PreviewFileItem | undefined) => {
        setImageEditorSelection(version ? { key: previewContentKey, item: version } : undefined)
      },
      [previewContentKey]
    )
    const imageEditorItem =
      imageEditorSelection?.key === previewContentKey ? imageEditorSelection.item : undefined
    const [imageEditAction, setImageEditAction] = useState<PreviewImageEditAction>()
    const reportImageEditAction = useCallback(
      (action: PreviewImageEditAction | undefined): void => {
        setImageEditAction(action)
      },
      []
    )
    const canShowProvenance = Boolean(
      (imageEditorItem ?? previewItem).source !== 'upload' &&
      (imageEditorItem ?? previewItem).artifactId &&
      projectId
    )
    const requestedProvenanceOpen =
      storedItem?.fileViewState?.provenanceOpen ??
      (provenanceTarget?.surfaceKey === surfaceKey ? true : undefined)
    const showProvenance =
      canShowProvenance &&
      (requestedProvenanceOpen ??
        (widePreview && renderContent && mode === 'view' && dismissedProvenanceKey !== surfaceKey))
    const provenanceFocused = showProvenance && !widePreview
    const updateFileView = (patch: PreviewFileViewState): void => {
      if (storedItem) {
        usePreviewWorkbenchStore.getState().setFileViewState(projectId, item.id, patch)
      }
      if (patch.provenanceOpen !== undefined) {
        setProvenanceTarget(
          patch.provenanceOpen
            ? { surfaceKey, initialTab: patch.provenanceTab === 'sources' ? 'sources' : undefined }
            : undefined
        )
        if (!patch.provenanceOpen) setDismissedProvenanceKey(surfaceKey)
      }
    }
    const lineageKey = `${projectId ?? ''}:${previewItem.sessionId}:${previewItem.artifactId ?? ''}`
    // Finalization increments the owning Session's filesRevision even when this already-open preview
    // remains on an older Version. Include it in the request identity so the version navigator learns
    // about newly finalized Versions without forcing the user's current selection to change.
    const sessionFilesRevision = useSessionStore(
      (state) =>
        state.sessions.find((session) => session.id === previewItem.sessionId)?.filesRevision ?? 0
    )
    const originSessionArchived = useSessionStore(
      (state) =>
        state.sessions.find((session) => session.id === previewItem.sessionId)?.archivedAt !==
        undefined
    )
    // Selection and origin lifecycle changes can update a stable tab without changing its Artifact
    // identity. Keep the response keyed to the full request so stale lineage is never consumed.
    const lineageRequestKey = `${lineageKey}:${sessionFilesRevision}:${previewItem.selectedVersionId ?? ''}:${previewItem.originSession?.state ?? ''}`
    const initialLineage =
      lineageLoadState?.key === lineageRequestKey && lineageLoadState.phase === 'loaded'
        ? lineageLoadState.value
        : undefined
    const historyLineage =
      lineageLoadState?.key.startsWith(lineageKey + ':') && lineageLoadState.phase === 'loaded'
        ? lineageLoadState.value
        : undefined
    const lineageHistory = useVersionHistoryPages({
      historyKey:
        lineageKey +
        ':' +
        (historyLineage?.headVersion?.versionId ??
          historyLineage?.versions.at(-1)?.versionId ??
          ''),
      initial: historyLineage,
      loadPage: async (cursor) => {
        const value = unwrapProvenanceRead(
          await window.api.artifacts.getLineage({
            projectId: projectId!,
            appSessionId: previewItem.sessionId,
            artifactId: previewItem.artifactId!,
            versionId: previewItem.selectedVersionId,
            cursor
          })
        )
        if (!value) throw new Error('Artifact history is unavailable.')
        return value
      }
    })
    const lineage = useMemo(
      () => (initialLineage ? { ...initialLineage, versions: lineageHistory.versions } : undefined),
      [initialLineage, lineageHistory.versions]
    )
    const lineageFailed =
      lineageLoadState?.key === lineageRequestKey && lineageLoadState.phase === 'error'
    const exactSelectedVersion =
      lineage && previewItem.selectedVersionId
        ? resolveArtifactVersionDescriptor(lineage, previewItem.selectedVersionId)
        : undefined
    const newestLoadedVersion = lineage?.versions.at(-1)
    const selectionIsNewerThanLoadedLineage =
      typeof previewItem.versionNumber === 'number' &&
      typeof newestLoadedVersion?.versionNumber === 'number' &&
      previewItem.versionNumber > newestLoadedVersion.versionNumber
    const selectedVersion =
      exactSelectedVersion ??
      (lineage && !previewItem.managedFileId && !selectionIsNewerThanLoadedLineage
        ? resolveArtifactVersionDescriptor(lineage, previewItem.selectedVersionId)
        : undefined)
    // Literature belongs to the Artifact Version even when the file is also exposed through a
    // managed-file projection, whose navigation descriptor intentionally remains independent.
    const selectedLiteratureVersion = lineage
      ? resolveArtifactVersionDescriptor(lineage, previewItem.selectedVersionId)
      : undefined
    const selectedVersionId = selectedVersion?.versionId ?? previewItem.selectedVersionId
    // Default managed previews follow the DB head without pinning the tab, while annotations still
    // need the exact immutable Version that is currently visible.
    const annotationVersionId = managedNavigationInspect?.selectedVersionId ?? selectedVersionId
    const resolvedPreviewItem = useMemo(
      () =>
        selectedVersion && projectId
          ? createPreviewFileItemForArtifactVersion({
              item: previewItem,
              version: selectedVersion,
              projectId
            })
          : previewItem,
      [selectedVersion, projectId, previewItem]
    )
    // Bind byte reads and shared renderer caches to the confirmed immutable selection without
    // pinning the workbench tab, which must keep following future head notifications.
    const contentVersion =
      managedNavigationInspect?.selectedVersion ??
      managedNavigationInspect?.versions.find(
        (version) => version.id === managedNavigationInspect.selectedVersionId
      )
    const contentItem = useMemo(
      () =>
        managedNavigationInspect && contentVersion && !previewItem.selectedVersionId
          ? createPreviewFileItemForManagedVersion({
              item: resolvedPreviewItem,
              version: contentVersion,
              projectId: managedNavigationInspect.projectId,
              sessionId: managedNavigationInspect.sessionId
            })
          : resolvedPreviewItem,
      [managedNavigationInspect, contentVersion, previewItem.selectedVersionId, resolvedPreviewItem]
    )
    const attachmentPreview = usePackageAttachmentPreview(
      contentItem,
      workbenchConnected || contentItem.attachmentIsZip === true
    )
    // An editor owns a draft of its confirmed baseline, even when a newer head arrives.
    const actionItem = imageEditorItem ?? resolvedPreviewItem
    const provenanceItem =
      mode === 'edit' && editBaseline ? editBaseline.item : (imageEditorItem ?? contentItem)
    const {
      action: linkedPdfContextAction,
      readingContextBindingId,
      readingPositionKey
    } = usePdfContextAction(contentItem, onPdfContextError, {
      link: onLinkReadingContext,
      unlink: onUnlinkReadingContext
    })
    const pdfContextAction: PdfContextAction | undefined = onReadWithAgent
      ? {
          state: 'link',
          label: t('Read with agent'),
          active: false,
          pending: false,
          run: () => onReadWithAgent(resolvedPreviewItem)
        }
      : allowReadingContext
        ? linkedPdfContextAction
        : undefined
    const downloadVersionContext = imageEditorItem
      ? undefined
      : managedWorkflow.downloadVersionContext
    const managedDownload = useManagedFileDownload({
      source: actionItem.source ?? 'artifact',
      path: actionItem.path,
      ...(actionItem.projectId && actionItem.managedFileId
        ? {
            projectId: actionItem.projectId,
            fileId: actionItem.managedFileId,
            ...(downloadVersionContext ??
              (actionItem.selectedVersionId ? { versionId: actionItem.selectedVersionId } : {}))
          }
        : {}),
      suggestedName: actionItem.name
    })
    const pdfPageCountKey = JSON.stringify([
      contentItem.id,
      contentItem.path,
      contentItem.selectedVersionId,
      previewContentKey
    ])
    const [pdfPageCount, setPdfPageCount] = useState<{ key: string; count: number }>()
    const confirmedPdfPageCount =
      contentItem.format === 'pdf' && pdfPageCount?.key === pdfPageCountKey
        ? pdfPageCount.count
        : undefined
    useEffect(() => {
      onPdfPageCountChange?.(confirmedPdfPageCount)
    }, [confirmedPdfPageCount, onPdfPageCountChange])
    const hidePdfReadingEntry = contentItem.format === 'pdf' && (confirmedPdfPageCount ?? 0) <= 1
    const visiblePdfContextAction =
      hidePdfReadingEntry && pdfContextAction?.state === 'link' ? undefined : pdfContextAction
    const pdfProseRegions = usePreviewWorkbenchStore((state) =>
      readingContextBindingId
        ? state.pdfProseRegionsByBindingId[readingContextBindingId]
        : undefined
    )
    const pdfProseRegionsScope = usePreviewWorkbenchStore((state) => state.pdfProseRegionsScope)
    const pdfProseRegionIdentityKey = JSON.stringify([
      pdfProseRegionsScope,
      readingContextBindingId
    ])
    const reportPdfProseRegions = useCallback(
      (regions: NonNullable<PreviewInteractionPort['pdfProseRegions']>): void => {
        if (!readingContextBindingId || (pdfOwner && !pdfOwner.isCurrent())) return
        if (usePreviewWorkbenchStore.getState().pdfProseRegionsScope !== pdfProseRegionsScope)
          return
        usePreviewWorkbenchStore.getState().setPdfProseRegions(readingContextBindingId, regions)
      },
      [readingContextBindingId, pdfOwner, pdfProseRegionsScope]
    )
    const reportPdfReadingPosition = useCallback(
      (position: { pageNumber: number; pageCount: number }): void => {
        setPdfPageCount((current) =>
          current?.key === pdfPageCountKey && current.count === position.pageCount
            ? current
            : { key: pdfPageCountKey, count: position.pageCount }
        )
        if (!readingPositionKey || (pdfOwner && !pdfOwner.isCurrent())) return
        usePreviewWorkbenchStore.getState().setPdfReadingPosition(readingPositionKey, position)
      },
      [pdfPageCountKey, readingPositionKey, pdfOwner]
    )
    const stageLocalPath = window.api.uploads?.stageLocalPath
    const normalizedMimeType = resolvedPreviewItem.mimeType?.split(';', 1)[0]?.trim().toLowerCase()
    const isHtmlFile =
      normalizedMimeType === 'text/html' ||
      getFileExtension(resolvedPreviewItem.name) === 'html' ||
      getFileExtension(resolvedPreviewItem.name) === 'htm'
    const isLocalHtmlFile = resolvedPreviewItem.source === 'local' && isHtmlFile
    const isManagedArtifactHtmlFile =
      (resolvedPreviewItem.source ?? 'artifact') === 'artifact' && isHtmlFile
    // Only register the shared header/menu action when the current surface provides it.
    const canOpenManagedHtmlInBrowser =
      isManagedArtifactHtmlFile && typeof window.api.artifacts?.openInBrowser === 'function'

    const copyPath = async (): Promise<void> => {
      setLocalActionFailure(undefined)
      if (!navigator.clipboard?.writeText) {
        setLocalActionFailure({
          title: t('Could not copy the file path.'),
          retry: () => void copyPath()
        })
        return
      }

      try {
        await navigator.clipboard.writeText(resolvedPreviewItem.path)
        setCopied(true)
        clearTimeout(copiedTimer.current)
        copiedTimer.current = setTimeout(() => setCopied(false), 1500)
      } catch (error) {
        setLocalActionFailure({
          title: t('Could not copy the file path.'),
          detail: errorDetail(error),
          retry: () => void copyPath()
        })
      }
    }

    const downloadLocalFile = async (): Promise<void> => {
      setLocalActionFailure(undefined)
      try {
        await window.api.saveManagedFile({
          source: 'local',
          path: resolvedPreviewItem.path,
          suggestedName: resolvedPreviewItem.name,
          ...(isLocalFilmPreview(resolvedPreviewItem) && { compactResearchFilm: true })
        })
      } catch (error) {
        console.error(`Failed to download local file: ${resolvedPreviewItem.name}`, error)
        setLocalActionFailure({
          title: t('Could not download this file.'),
          detail: errorDetail(error),
          retry: () => void downloadLocalFile()
        })
      }
    }

    const openHtmlInBrowser = async (): Promise<void> => {
      setLocalActionFailure(undefined)
      try {
        if (resolvedPreviewItem.source === 'local') {
          await window.api.localFs.openInBrowser(resolvedPreviewItem.path)
        } else {
          // Use the same immutable selection as the rendered bytes, including default head previews.
          const artifactId = contentItem.artifactId ?? contentItem.managedFileId
          if (!artifactId || !contentItem.projectId) {
            throw new Error(t('Could not open this file.'))
          }
          await window.api.artifacts.openInBrowser({
            projectId: contentItem.projectId,
            artifactId,
            ...(typeof contentItem.versionNumber === 'number'
              ? { versionNumber: contentItem.versionNumber }
              : {})
          })
        }
      } catch (error) {
        setLocalActionFailure({
          title: t('Could not open this file.'),
          detail: errorDetail(error),
          retry: () => void openHtmlInBrowser()
        })
      }
    }

    const revealLocalHtmlInFolder = async (): Promise<void> => {
      setLocalActionFailure(undefined)
      try {
        await window.api.localFs.reveal(resolvedPreviewItem.path)
      } catch (error) {
        setLocalActionFailure({
          title: t('Could not open that folder.'),
          detail: errorDetail(error),
          retry: () => void revealLocalHtmlInFolder()
        })
      }
    }

    const saveLocalFileAsArtifact = async (): Promise<void> => {
      if (!stageLocalPath || saveAsArtifactState === 'saving') return

      setLocalActionFailure(undefined)
      setSaveAsArtifactState('saving')
      try {
        const navigationProjectId = useNavigationStore.getState().activeProjectId
        await stageLocalPath({
          transferId: crypto.randomUUID(),
          name: resolvedPreviewItem.name,
          sourcePath: resolvedPreviewItem.path,
          ...(navigationProjectId ? { projectId: navigationProjectId } : {})
        })
        setSaveAsArtifactState('saved')
      } catch (error) {
        console.error(`Failed to save local file as artifact: ${resolvedPreviewItem.name}`, error)
        setSaveAsArtifactState('idle')
        setLocalActionFailure({
          title: t('Could not save this file as an artifact.'),
          detail: errorDetail(error),
          retry: () => void saveLocalFileAsArtifact()
        })
      }
    }

    // Copy feedback is transient and must not outlive a closed or replaced preview.
    useEffect(() => () => clearTimeout(copiedTimer.current), [])
    const isDirty =
      (mode === 'edit' && editBaseline !== undefined && draft !== editBaseline.text) ||
      (pptxEditing && pptxSession.dirty)
    useEffect(() => {
      if (!isDirty) return
      const preventUnload = (event: BeforeUnloadEvent): void => {
        event.preventDefault()
        // Chromium/Electron's legacy path also requires a return value.
        event.returnValue = ''
      }
      window.addEventListener('beforeunload', preventUnload)
      return () => window.removeEventListener('beforeunload', preventUnload)
    }, [isDirty])
    const discardEdit = useCallback((): void => {
      saveGenerationRef.current += 1
      pendingSaveRef.current = undefined
      setSaving(false)
      setMode('view')
      setDraft('')
      setEditBaseline(undefined)
      setEditError(undefined)
      setConflictHead(undefined)
    }, [])
    const invalidateSave = (): void => {
      saveGenerationRef.current += 1
      pendingSaveRef.current = undefined
      setSaving(false)
    }
    const finishVersionSelection = (preserveDiffMode: boolean): void => {
      invalidateSave()
      managedWorkflow.resetForVersionSelection(preserveDiffMode)
      setDraft('')
      setEditBaseline(undefined)
    }

    const guardLeave = useCallback(
      (action: () => boolean | void): boolean => {
        if (activePdfTranslation) {
          setPendingTranslationLeave((current) => current ?? action)
          return false
        }
        if (!isDirty) return true
        setPendingLeaveAction((current) => current ?? action)
        return false
      },
      [isDirty, activePdfTranslation]
    )
    const requestLeave = useCallback(
      (action: () => boolean | void): boolean => guardLeave(action) && action() !== false,
      [guardLeave]
    )
    useImperativeHandle(ref, () => ({ requestLeave }), [requestLeave])

    useEffect(() => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
      }
    }, [])

    useEffect(
      () =>
        leaveGuardScope
          ? previewLeaveGuards.register(leaveGuardScope, guardLeave, () => isDirty)
          : undefined,
      [guardLeave, leaveGuardScope, isDirty]
    )

    useEffect(() => {
      if (acceptedIdentityTransitionRef.current === itemIdentityKey) {
        acceptedIdentityTransitionRef.current = undefined
        return
      }
      const generation = ++saveGenerationRef.current
      pendingSaveRef.current = undefined
      setMode('view')
      setDraft('')
      setEditBaseline(undefined)
      setEditError(undefined)
      setConflictHead(undefined)
      setSaving(false)
      return () => {
        if (saveGenerationRef.current === generation) saveGenerationRef.current += 1
      }
    }, [itemIdentityKey])

    useEffect(() => {
      let active = true
      if (!projectId || !previewItem.artifactId || previewItem.source === 'upload') return

      void window.api.artifacts
        .getLineage({
          projectId,
          appSessionId: previewItem.sessionId,
          artifactId: previewItem.artifactId,
          ...(previewItem.selectedVersionId ? { versionId: previewItem.selectedVersionId } : {})
        })
        .then((value) => {
          if (active)
            setLineageLoadState({
              key: lineageRequestKey,
              phase: 'loaded',
              value: unwrapProvenanceRead(value)
            })
        })
        .catch(() => {
          if (active) setLineageLoadState({ key: lineageRequestKey, phase: 'error' })
        })

      return () => {
        active = false
      }
    }, [
      lineageKey,
      lineageRequestKey,
      lineageRetryToken,
      previewItem.artifactId,
      previewItem.sessionId,
      previewItem.selectedVersionId,
      previewItem.source,
      projectId
    ])

    const applyVersionItem = (
      nextItem: PreviewFileItem,
      skipWorkbenchGuard = false,
      onApplied?: () => void
    ): boolean => {
      if (!skipWorkbenchGuard) {
        return requestLeave(() => {
          applyVersionItem(nextItem, true, onApplied)
        })
      }
      const nextIdentityKey = `${nextItem.projectId ?? ''}:${nextItem.source ?? 'artifact'}:${nextItem.id}:${nextItem.managedFileId ?? ''}:${nextItem.artifactId ?? ''}:${nextItem.selectedVersionId ?? ''}:${nextItem.managedFileId ? '' : nextItem.path}`
      if (workbenchConnected) {
        acceptedIdentityTransitionRef.current = nextIdentityKey
        if (!usePreviewWorkbenchStore.getState().upsertItem(nextItem, true)) {
          acceptedIdentityTransitionRef.current = undefined
          return false
        }
      } else {
        if (onItemChange) acceptedIdentityTransitionRef.current = nextIdentityKey
        onItemChange?.(nextItem)
        // Uncontrolled surfaces own their local selection; controlled Dialogs publish through
        // onItemChange and must not retain an origin-keyed override that can become stale.
        if (!onItemChange) setVersionOverride({ key: itemIdentityKey, item: nextItem })
      }
      // Invalidate pending retry lookups synchronously; the following render will advance the
      // generation again if the complete request or selected identity also changed.
      retryGenerationRef.current += 1
      onApplied?.()
      return true
    }

    const managedRetryRequest = createProjectFileResolveRequest(resolvedPreviewItem, projectId)
    const retryGenerationKey = JSON.stringify([
      retryResolutionEnabled,
      previewIdentityKey,
      managedRetryRequest?.projectId,
      managedRetryRequest?.sessionId,
      managedRetryRequest?.source,
      managedRetryRequest?.fileIdHint,
      managedRetryRequest?.identityHint,
      managedRetryRequest?.name
    ])
    useLayoutEffect(() => {
      retryGenerationRef.current += 1
    }, [retryGenerationKey])
    const retryManagedPreview = managedRetryRequest
      ? (): Promise<void> => {
          const requestedGeneration = retryGenerationRef.current
          if (retryInFlightRef.current?.generation === requestedGeneration) {
            return retryInFlightRef.current.operation
          }
          const operation = (async (): Promise<void> => {
            try {
              const file = await window.api.projectFiles.resolveFile(managedRetryRequest)
              if (
                !file ||
                !retryResolutionEnabled ||
                !mountedRef.current ||
                retryGenerationRef.current !== requestedGeneration
              ) {
                return
              }
              // A retry repairs metadata for the same stable tab, so it must not prompt about an
              // unrelated identity transition before the failed preview can remount.
              applyVersionItem(refreshPreviewFileItemFromProjectFile(previewItem, file), true)
            } catch {
              // The runtime still remounts the original request so transient catalog failures do
              // not turn Retry into a no-op.
            }
          })()
          retryInFlightRef.current = { generation: requestedGeneration, operation }
          void operation.finally(() => {
            if (retryInFlightRef.current?.operation === operation) {
              retryInFlightRef.current = undefined
            }
          })
          return operation
        }
      : undefined

    const selectPreviewVersion = (versionId: string): void => {
      if (!lineage || !projectId) return
      const version = resolveArtifactVersionDescriptor(lineage, versionId)
      if (!version) return

      applyVersionItem(
        createPreviewFileItemForArtifactVersion({ item: previewItem, version, projectId })
      )
    }

    const originSessionDeleted =
      lineage?.originSession.state === 'deleted' || previewItem.originSession?.state === 'deleted'
    const currentOriginSessionState =
      lineage?.originSession.state ?? previewItem.originSession?.state ?? 'active'
    const originSessionUnavailable =
      originSessionDeleted || currentOriginSessionState === 'deleting'
    const canViewInContext =
      actionItem.source !== 'upload' &&
      actionItem.artifactId !== undefined &&
      projectId !== undefined &&
      !originSessionUnavailable
    const viewInContext = (): void => {
      if (!projectId) return
      const sourceMessageId =
        lineage && actionItem.artifactId === previewItem.artifactId
          ? resolveArtifactVersionDescriptor(
              lineage,
              imageEditorItem?.selectedVersionId ?? annotationVersionId
            )?.messageId
          : undefined
      // Resolve the visible version's origin only after guarded navigation succeeds.
      const afterNavigate = sourceMessageId
        ? (): void => {
            useSearchMessageFocusStore.getState().request({
              projectId,
              sessionId: actionItem.sessionId,
              messageId: sourceMessageId,
              navigationRevision: useNavigationStore.getState().userNavigationRevision
            })
            onViewInContextNavigate?.()
          }
        : onViewInContextNavigate
      useNavigationStore
        .getState()
        .openSession(projectId, actionItem.sessionId, 'user', afterNavigate)
    }
    const openProvenance =
      actionItem.source !== 'upload' && actionItem.artifactId && projectId
        ? (): void => updateFileView({ provenanceOpen: true })
        : undefined
    const closePreview = (): void => {
      const close = (): void => {
        invalidateSave()
        onClose()
      }
      if (workbenchConnected) close()
      else requestLeave(close)
    }

    const selectProvenanceVersion = (nextItem: PreviewFileItem): boolean => {
      if (imageEditorItem) return true
      return applyVersionItem(nextItem, false, () => finishVersionSelection(false))
    }

    const selectManagedVersion = (versionId: string): void => {
      if (!managedNavigationInspect || !projectId) return
      const version = [
        managedNavigationInspect.selectedVersion,
        managedNavigationInspect.headVersion,
        managedNavigationInspect.previousVersion,
        managedNavigationInspect.nextVersion,
        ...managedNavigationInspect.versions
      ].find((candidate) => candidate?.id === versionId)
      if (!version) return
      const nextItem = createPreviewFileItemForManagedVersion({
        item: previewItem,
        version,
        projectId,
        sessionId: managedNavigationInspect.sessionId
      })
      applyVersionItem(nextItem, false, () => finishVersionSelection(true))
    }

    const beginEdit = (): void => {
      if (!managedInspect?.canEdit || managedInspect.text === undefined) return
      pendingSaveRef.current = undefined
      setDraft(managedInspect.text)
      setEditBaseline({
        text: managedInspect.text,
        expectedHeadVersionId: managedInspect.headVersionId,
        basedOnVersionId: managedInspect.selectedVersionId,
        item: contentItem
      })
      setEditError(undefined)
      setConflictHead(undefined)
      setMode('edit')
    }

    const copyEditDraft = async (): Promise<void> => {
      const generation = saveGenerationRef.current
      try {
        await navigator.clipboard.writeText(draft)
        if (saveGenerationRef.current !== generation) return
        setCopied(true)
        clearTimeout(copiedTimer.current)
        copiedTimer.current = setTimeout(() => setCopied(false), 1500)
      } catch {
        if (saveGenerationRef.current !== generation) return
        setEditError(t('Could not copy the draft. Select the text and copy it manually.'))
      }
    }

    // Restoring history is an intentional new version even without editing its text.
    const restoringHistory = Boolean(
      editBaseline && editBaseline.basedOnVersionId !== editBaseline.expectedHeadVersionId
    )
    const saveEdit = async (): Promise<void> => {
      if (
        !managedIdentity ||
        !managedInspect?.canEdit ||
        !editBaseline ||
        (draft === editBaseline.text && !restoringHistory) ||
        saving
      )
        return
      setSaving(true)
      setEditError(undefined)
      const saveGeneration = saveGenerationRef.current
      let result
      try {
        const previous = pendingSaveRef.current
        // An uncertain result can already be committed. Retry exactly that operation, but never
        // reuse its identity for a different file, baseline, or payload.
        if (
          !previous ||
          previous.source !== managedIdentity.source ||
          previous.projectId !== managedIdentity.projectId ||
          previous.fileId !== managedIdentity.fileId ||
          previous.basedOnVersionId !== editBaseline.basedOnVersionId ||
          previous.expectedHeadVersionId !== editBaseline.expectedHeadVersionId ||
          previous.content !== draft
        ) {
          pendingSaveRef.current = {
            ...managedIdentity,
            basedOnVersionId: editBaseline.basedOnVersionId,
            expectedHeadVersionId: editBaseline.expectedHeadVersionId,
            content: draft,
            restore: restoringHistory,
            operationId: crypto.randomUUID()
          }
        }
        result = await window.api.managedFileVersions.saveTextEdit(pendingSaveRef.current!)
      } catch {
        if (saveGenerationRef.current !== saveGeneration) return
        setSaving(false)
        setEditError(t('Changes could not be saved.'))
        return
      }
      if (saveGenerationRef.current !== saveGeneration) return
      setSaving(false)
      if (!result.ok) {
        // Only confirmed terminal failures permit a new operation; uncertain results must replay.
        if (result.error.code === 'STORAGE_COLLISION' || result.error.code === 'OPERATION_FAILED')
          pendingSaveRef.current = undefined
        setEditError(managedSaveErrorMessage(result.error.code, t))
        return
      }
      if (result.value.kind === 'conflict') {
        setConflictHead(result.value.actualHead)
        setEditError(t('This file has a newer version.'))
        return
      }
      pendingSaveRef.current = undefined
      setMode('view')
      setEditBaseline(undefined)
      setDraft('')
      if (result.value.kind === 'created' && projectId) {
        applyVersionItem(
          {
            ...createPreviewFileItemForManagedVersion({
              item: previewItem,
              version: result.value.version,
              projectId,
              sessionId: managedInspect.sessionId
            }),
            selectedVersionId: undefined
          },
          true
        )
      }
      managedWorkflow.refreshInspect()
    }

    const beginPptxEdit = (): void => {
      if (!canEditPptx) return
      setConflictHead(undefined)
      setPptxRebaseFailedFor(undefined)
      setEditError(undefined)
      void pptxSession.begin().then((started) => {
        if (!started) return
        setPptxEditing(true)
        setMode('edit')
      })
    }
    const discardPptxEdit = (): void => {
      pptxSession.discard()
      setPptxEditing(false)
      setConflictHead(undefined)
      setPptxRebaseFailedFor(undefined)
      setEditError(undefined)
      setMode('view')
    }
    const savePptxEdit = async (): Promise<void> => {
      if (!pptxEditing || !projectId || !managedInspect) return
      setEditError(undefined)
      const outcome = await pptxSession.save()
      if (outcome.kind === 'conflict') {
        setConflictHead(outcome.result.actualHead)
        setEditError(t('This file has a newer version.'))
        return
      }
      if (outcome.kind === 'failed') {
        setEditError(t('Changes could not be saved.'))
        return
      }
      const sessionId = managedInspect.sessionId
      pptxSession.discard()
      setPptxEditing(false)
      setMode('view')
      if (outcome.result.kind === 'created') {
        applyVersionItem(
          {
            ...createPreviewFileItemForManagedVersion({
              item: previewItem,
              version: outcome.result.version,
              projectId,
              sessionId
            }),
            selectedVersionId: undefined
          },
          true
        )
      }
      managedWorkflow.refreshInspect()
    }
    // Replays unsaved slide edits onto a newer head; if they no longer apply, only discarding
    // (through "View latest version") remains.
    const rebasePptxEdit = async (head: ManagedFileVersionDescriptor): Promise<void> => {
      setEditError(undefined)
      if (await pptxSession.rebase(head.id)) {
        setConflictHead(undefined)
        return
      }
      setConflictHead(head)
      setPptxRebaseFailedFor(head.id)
      setEditError(t('Your edits could not be applied to the newer version.'))
    }
    const pptxNewerHead = !pptxEditing
      ? undefined
      : (conflictHead ?? (pptxSession.headMoved ? managedInspect?.headVersion : undefined))
    const canRebasePptx =
      pptxNewerHead !== undefined &&
      pptxNewerHead.id !== pptxRebaseFailedFor &&
      pptxSession.phase === 'ready'
    const acceptPptxDraft = async (): Promise<void> => {
      if (!projectId || !managedInspect) return
      const result = await pptxDraft.accept()
      if (!result) return
      setReviewedDraftId(undefined)
      if (result.kind === 'created') {
        applyVersionItem(
          {
            ...createPreviewFileItemForManagedVersion({
              item: previewItem,
              version: result.version,
              projectId,
              sessionId: managedInspect.sessionId
            }),
            selectedVersionId: undefined
          },
          true
        )
      }
      managedWorkflow.refreshInspect()
    }

    const toggleDiff = (): void => {
      if (!managedIdentity) return
      if (mode === 'diff') {
        managedWorkflow.stopDiff()
        return
      }
      if (!managedInspect?.canDiff) return
      requestLeave(() => {
        invalidateSave()
        managedWorkflow.startDiff()
      })
    }

    const managedDownloadUnavailable =
      (resolvedPreviewItem.source === 'artifact' || resolvedPreviewItem.source === 'upload') &&
      (!resolvedPreviewItem.projectId || !resolvedPreviewItem.managedFileId)
    const addPdfTarget = resolvePdfContextTarget(resolvedPreviewItem)
    const addPdfSessionId = managedNavigationInspect?.sessionId ?? resolvedPreviewItem.sessionId
    const addPdfReadOnly = useSessionStore((state) =>
      Boolean(state.sessions.find((session) => session.id === addPdfSessionId)?.packageOrigin)
    )
    const addPdfBinding =
      addPdfTarget &&
      addPdfTarget.sourceKind !== 'literature-attachment-version' &&
      addPdfTarget.sourceFileId &&
      projectId &&
      addPdfSessionId &&
      !addPdfReadOnly &&
      !annotationVersionPending
        ? {
            'pdf-add-to-literature': {
              execute: async () => {
                const navigationRevision = useNavigationStore.getState().userNavigationRevision
                const result = await window.api.bookmarks.resolvePdfSource({
                  projectId,
                  sessionId: addPdfSessionId,
                  sourceKind: addPdfTarget.sourceKind as 'upload-version' | 'artifact-version',
                  sourceFileId: addPdfTarget.sourceFileId!,
                  versionId: addPdfTarget.sourceVersionId
                })
                if (!result.ok)
                  throw new Error(t('PDF annotations are unavailable for this source.'))
                if (useNavigationStore.getState().userNavigationRevision !== navigationRevision)
                  return
                useNavigationStore.getState().openProjectLiterature(projectId, 'user', {
                  pdf: result.source
                })
              }
            }
          }
        : {}
    const previewActionBindings: PreviewActionBindings =
      resolvedPreviewItem.source === 'packageAttachment'
        ? {
            'add-to-chat': allowAddToChat
              ? {
                  execute: async () => {
                    setAttachmentActionFailed(false)
                    if (
                      !(await addPackageAttachmentToChat({
                        projectId: resolvedPreviewItem.projectId!,
                        sessionId: resolvedPreviewItem.sessionId,
                        attachmentId: parsePackageAttachmentPreviewPath(resolvedPreviewItem.path)
                          .attachmentId
                      }))
                    )
                      throw new Error(t('Could not attach the file. Try again.'))
                    contextMenuComposerFocusRequestedRef.current = true
                  }
                }
              : undefined,
            close: { execute: closePreview }
          }
        : resolvedPreviewItem.source === 'local'
          ? {
              'copy-path': {
                execute: copyPath,
                ...(copied ? { labelKey: 'Copied', icon: Check } : {})
              },
              ...(isLocalHtmlFile
                ? {
                    'open-in-browser': { execute: openHtmlInBrowser },
                    'reveal-in-folder': { execute: revealLocalHtmlInFolder }
                  }
                : {}),
              download: { execute: downloadLocalFile },
              'save-as-artifact': {
                execute: saveLocalFileAsArtifact,
                hidden: !stageLocalPath || saveAsArtifactState === 'saved',
                disabled: saveAsArtifactState === 'saving',
                ...(saveAsArtifactState === 'saving' ? { labelKey: 'Saving…' } : {})
              },
              ...(onOpenFullScreen ? { 'open-fullscreen': { execute: onOpenFullScreen } } : {}),
              close: { execute: closePreview }
            }
          : {
              ...addPdfBinding,
              ...(canOpenManagedHtmlInBrowser
                ? { 'open-in-browser': { execute: openHtmlInBrowser } }
                : {}),
              ...(visiblePdfContextAction
                ? {
                    'pdf-context': {
                      execute: () => {
                        // Linking intentionally moves focus to the composer after the menu closes.
                        contextMenuComposerFocusRequestedRef.current =
                          visiblePdfContextAction.state !== 'remove'
                        return visiblePdfContextAction.run()
                      },
                      disabled: visiblePdfContextAction.disabled || visiblePdfContextAction.pending,
                      labelKey:
                        visiblePdfContextAction.state === 'remove'
                          ? 'Remove PDF from context'
                          : 'Read with agent',
                      icon: visiblePdfContextAction.state === 'remove' ? Link2Off : BookOpen
                    }
                  }
                : {}),
              ...(openProvenance ? { provenance: { execute: openProvenance } } : {}),
              ...(canViewInContext
                ? {
                    'view-in-context': {
                      execute: viewInContext,
                      disabled: originSessionArchived
                    }
                  }
                : {}),
              download: {
                execute: managedDownload.execute,
                disabled: managedDownload.status === 'saving' || managedDownloadUnavailable
              },
              ...(onOpenFullScreen ? { 'open-fullscreen': { execute: onOpenFullScreen } } : {}),
              close: { execute: closePreview }
            }
    const previewActionIdentityKey = JSON.stringify([
      actionItem.id,
      actionItem.path,
      actionItem.managedFileId ?? null,
      actionItem.selectedVersionId ?? null,
      actionItem.mtimeMs ?? null
    ])
    const previewActionRecipe =
      resolvedPreviewItem.source === 'packageAttachment'
        ? PACKAGE_ATTACHMENT_PREVIEW_MENU_RECIPE
        : resolvedPreviewItem.source === 'local'
          ? LOCAL_PREVIEW_MENU_RECIPE
          : resolvedPreviewItem.format === 'pdf'
            ? MANAGED_PDF_PREVIEW_MENU_RECIPE
            : MANAGED_PREVIEW_MENU_RECIPE
    const previewActionTargetId = 'preview-file-content'

    const [browserView, setBrowserView] = useState<'file' | 'web'>()
    const browserControls: BrowserFileControls = {
      attach: setBrowserView,
      bindings: previewActionBindings,
      identityKey: previewActionIdentityKey,
      close: closePreview,
      actions: (source) => <BrowserFileActions item={contentItem} source={source} />,
      versions: managedNavigationInspect ? (
        <BrowserVersions
          versions={managedNavigationInspect.versions}
          current={managedNavigationInspect.selectedVersionId}
          select={selectManagedVersion}
          more={<VersionHistoryLoadButton history={managedWorkflow.history} />}
        />
      ) : lineage ? (
        <BrowserVersions
          versions={lineage.versions.map((v) => ({
            id: v.versionId,
            versionNumber: v.versionNumber
          }))}
          current={selectedVersionId}
          select={selectPreviewVersion}
          more={<VersionHistoryLoadButton history={lineageHistory} />}
        />
      ) : undefined
    }
    return (
      <ActionMenuProvider
        testId="preview-content-context-menu"
        contentClassName={actionMenuContentClassName}
        onActionError={(error, { actionId }) => {
          if (resolvedPreviewItem.source === 'packageAttachment' && actionId === 'add-to-chat')
            setAttachmentActionFailed(true)
          else console.error('Failed to execute preview content action', error)
        }}
        onOpenChange={(_targetId, open) => {
          if (open) contextMenuComposerFocusRequestedRef.current = false
        }}
      >
        <PreviewActionMenuAdapterProvider targetId={previewActionTargetId}>
          <ActionMenuTarget<PreviewCapabilityId, undefined>
            targetId={previewActionTargetId}
            identityKey={previewActionIdentityKey}
            catalog={PREVIEW_CAPABILITY_CATALOG}
            recipe={previewActionRecipe}
            bindings={browserView === 'web' ? {} : previewActionBindings}
            invocation={undefined}
            resolveInvocation={(event) => {
              if (browserView === 'web' || provenanceFocused || !renderContent || mode === 'edit')
                return null
              if (
                !(event.target instanceof Element) ||
                !event.target.closest('[data-preview-action-menu-content]')
              ) {
                return null
              }
              return shouldHandlePreviewContextMenu(event.target) ? undefined : null
            }}
            onRestoreFocus={(restoreDefault) => {
              if (!contextMenuComposerFocusRequestedRef.current) restoreDefault()
            }}
            asChild
          >
            <div
              ref={surfaceRef}
              data-testid="preview-file-root"
              className="relative flex size-full min-h-0 flex-col overflow-hidden"
            >
              {browserView !== 'web' && managedWorkflow.acceptHtmlUpdate && (
                <Alert
                  level="info"
                  variant="inline"
                  description={t('This file has a newer version.')}
                  actions={{
                    primary: { label: t('Reload file'), onClick: managedWorkflow.acceptHtmlUpdate }
                  }}
                />
              )}
              {!browserView && (
                <PreviewFileHeader
                  item={actionItem}
                  attachmentStatus={
                    attachmentPreview.preview && (
                      <PackageAttachmentPreviewStatus preview={attachmentPreview.preview} />
                    )
                  }
                  onClose={closePreview}
                  onOpenFullScreen={
                    workbenchConnected && contentItem.format === 'video'
                      ? undefined
                      : onOpenFullScreen
                  }
                  onReload={() => setReloadToken((token) => token + 1)}
                  pdfContextAction={visiblePdfContextAction}
                  saveAsArtifactState={saveAsArtifactState}
                  managedDownload={managedDownload}
                  imageEditorVersionId={imageEditorItem?.selectedVersionId}
                  imageEditAction={
                    mode === 'view' && !provenanceFocused ? imageEditAction : undefined
                  }
                  provenanceEntry={provenanceEntry}
                  onOpenProvenance={openProvenance}
                  onViewInContext={canViewInContext ? viewInContext : undefined}
                  viewInContextDisabled={originSessionArchived}
                  tooltipClassName={tooltipClassName}
                  downloadVersionContext={downloadVersionContext}
                  checkingVersion={!provenanceFocused && managedWorkflow.inspectLoading}
                  managedControlsOnly={mode === 'edit'}
                  managedControls={
                    mode === 'edit' ? (
                      <div className="flex h-7 shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="text-text-000 hover:text-text-000"
                          onClick={() => {
                            requestLeave(() => {
                              if (pptxEditing) {
                                discardPptxEdit()
                                return
                              }
                              invalidateSave()
                              setMode('view')
                              setDraft('')
                              setEditBaseline(undefined)
                            })
                          }}
                        >
                          {t('Cancel')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          aria-label={t('Save changes')}
                          disabled={
                            pptxEditing
                              ? (!pptxSession.dirty && !pptxSession.restoring) ||
                                pptxSession.phase !== 'ready'
                              : (!isDirty && !restoringHistory) ||
                                saving ||
                                !managedInspect?.canEdit
                          }
                          onClick={() => void (pptxEditing ? savePptxEdit() : saveEdit())}
                        >
                          {pptxEditing
                            ? pptxSession.restoring && !pptxSession.dirty
                              ? t('Restore as new version')
                              : t('Save')
                            : restoringHistory && !isDirty
                              ? t('Restore as new version')
                              : t('Save')}
                        </Button>
                      </div>
                    ) : managedWorkflow.showTextTools && managedControlsInspect ? (
                      <>
                        {managedInspect?.canEdit ? (
                          <TooltipProvider>
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  className={previewHeaderActionClassName}
                                  aria-label={t('Edit {{name}}', {
                                    name: resolvedPreviewItem.name
                                  })}
                                  onClick={beginEdit}
                                >
                                  <Pencil aria-hidden="true" />
                                </Button>
                              </TooltipTrigger>
                              <TooltipContent className={tooltipClassName}>
                                {t('Edit content')}
                              </TooltipContent>
                            </Tooltip>
                          </TooltipProvider>
                        ) : null}
                        <TooltipProvider>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                type="button"
                                variant={mode === 'diff' ? 'default' : 'ghost'}
                                size="icon-xs"
                                className={
                                  mode === 'diff' ? undefined : previewHeaderActionClassName
                                }
                                aria-label={
                                  mode === 'diff'
                                    ? t('Stop comparing {{name}}', {
                                        name: resolvedPreviewItem.name
                                      })
                                    : t('Compare {{name}} with its source version', {
                                        name: resolvedPreviewItem.name
                                      })
                                }
                                disabled={mode !== 'diff' && !managedControlsInspect.canDiff}
                                onClick={toggleDiff}
                              >
                                <FileDiff aria-hidden="true" />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent className={tooltipClassName}>
                              {mode === 'diff'
                                ? t('Stop comparing {{name}}', { name: resolvedPreviewItem.name })
                                : managedControlsInspect.canDiff
                                  ? t('Compare with source version')
                                  : t('No source version to compare')}
                            </TooltipContent>
                          </Tooltip>
                        </TooltipProvider>
                      </>
                    ) : canEditPptx && managedControlsInspect ? (
                      <TooltipProvider>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              className={previewHeaderActionClassName}
                              aria-label={t('Edit {{name}}', { name: resolvedPreviewItem.name })}
                              disabled={pptxSession.phase === 'opening'}
                              onClick={beginPptxEdit}
                            >
                              <Pencil aria-hidden="true" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent className={tooltipClassName}>
                            {t('Edit presentation')}
                          </TooltipContent>
                        </Tooltip>
                      </TooltipProvider>
                    ) : undefined
                  }
                />
              )}
              {browserView ? null : !provenanceFocused &&
                !excludedByPackage &&
                !managedWorkflow.inspectLoading &&
                managedWorkflow.inspectError ? (
                <div className="max-h-64 shrink-0 overflow-y-auto border-b border-border-300/50 p-3">
                  <Alert
                    level="warning"
                    role="alert"
                    title={t('Version check failed.')}
                    description={managedWorkflow.inspectError.message}
                    diagnostics={{
                      mode: 'disclosure',
                      label: t('Diagnostics'),
                      text: managedWorkflow.inspectError.code
                    }}
                    actions={{
                      primary: { label: t('Retry'), onClick: managedWorkflow.refreshInspect }
                    }}
                  />
                </div>
              ) : null}
              {!provenanceFocused && lineageFailed ? (
                <div
                  role="alert"
                  className="flex shrink-0 items-center justify-between gap-2 border-b border-border-300/50 bg-danger-900 px-3 py-1 text-[11px] leading-4 text-danger-000"
                >
                  <span>{t('Could not load version history.')}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      setLineageLoadState({ key: lineageRequestKey, phase: 'loading' })
                      setLineageRetryToken((token) => token + 1)
                    }}
                    className="h-5 text-danger-000 hover:bg-danger-000/10 hover:text-danger-000"
                  >
                    {t('Retry')}
                  </Button>
                </div>
              ) : !provenanceFocused && managedNavigationInspect?.text !== undefined ? (
                <>
                  <ManagedVersionNavigation
                    inspect={managedNavigationInspect}
                    onSelect={selectManagedVersion}
                  />
                  <VersionHistoryLoadButton history={managedWorkflow.history} />
                </>
              ) : !provenanceFocused &&
                mode === 'view' &&
                canEditPptx &&
                managedNavigationInspect ? (
                <>
                  <ManagedVersionNavigation
                    inspect={managedNavigationInspect}
                    onSelect={(versionId) => {
                      setPptxCompare(undefined)
                      selectManagedVersion(versionId)
                    }}
                  />
                  <PptxVersionHistory
                    inspect={managedNavigationInspect}
                    comparing={pptxCompare !== undefined}
                    onSelect={(versionId) => {
                      setPptxCompare(undefined)
                      selectManagedVersion(versionId)
                    }}
                    onCompare={(base, target) => setPptxCompare({ surfaceKey, base, target })}
                  />
                  <VersionHistoryLoadButton history={managedWorkflow.history} />
                </>
              ) : !provenanceFocused &&
                !managedIdentity &&
                lineage &&
                hasManagedTextEditExtension(resolvedPreviewItem.name) ? (
                <>
                  <ArtifactVersionNavigation
                    lineage={lineage}
                    selectedVersionId={selectedVersionId}
                    onSelect={selectPreviewVersion}
                  />
                  <VersionHistoryLoadButton history={lineageHistory} />
                </>
              ) : null}
              {localActionFailure ? (
                <div className="shrink-0 max-h-[40%] overflow-y-auto">
                  <LocalFileActionAlert
                    failure={localActionFailure}
                    onDismiss={() => setLocalActionFailure(undefined)}
                  />
                </div>
              ) : null}
              {attachmentActionFailed && (
                <Alert
                  level="warning"
                  variant="inline"
                  role="alert"
                  description={t('Could not attach the file. Try again.')}
                  dismissLabel={t('Dismiss error')}
                  onDismiss={() => setAttachmentActionFailed(false)}
                />
              )}
              <PreviewProvenanceSplit
                mode={showProvenance ? (widePreview ? 'split' : 'provenance') : 'content'}
                provenance={
                  showProvenance &&
                  projectId &&
                  (!managedIdentity || provenanceItem.selectedVersionId) ? (
                    <aside
                      aria-label={t('Provenance')}
                      data-testid="preview-provenance-pane"
                      className="h-full min-h-0 min-w-0"
                    >
                      <ArtifactProvenancePanel
                        item={provenanceItem}
                        projectId={projectId}
                        onClose={() => updateFileView({ provenanceOpen: false })}
                        selectedTab={storedItem?.fileViewState?.provenanceTab}
                        onTabChange={
                          storedItem
                            ? (provenanceTab) => updateFileView({ provenanceTab })
                            : undefined
                        }
                        onVersionChange={selectProvenanceVersion}
                        preserveVersionSelection={Boolean(imageEditorItem)}
                        tooltipClassName={tooltipClassName}
                        initialTab={
                          provenanceTarget?.surfaceKey === surfaceKey
                            ? provenanceTarget.initialTab
                            : undefined
                        }
                      />
                    </aside>
                  ) : null
                }
              >
                <div
                  data-testid="preview-file-content-surface"
                  data-preview-action-menu-content
                  className={`${provenanceFocused ? 'hidden' : 'block'} h-full min-h-0 min-w-0 flex-1 bg-bg-000 ${contentItem.format === 'video' ? 'overflow-hidden' : 'overflow-y-auto'}`}
                >
                  {mode === 'edit' ? (
                    <div className="flex size-full min-h-0 flex-col">
                      {pptxEditing ? (
                        <div className="min-h-0 flex-1">
                          <PptxEditSurface
                            item={previewItem}
                            source={previewItem.source ?? 'artifact'}
                            session={pptxSession}
                            saving={saving}
                          />
                        </div>
                      ) : (
                        <textarea
                          autoFocus
                          aria-label={t('Edit {{name}} source', {
                            name: resolvedPreviewItem.name
                          })}
                          className="min-h-0 flex-1 resize-none bg-bg-000 p-4 font-mono text-sm leading-6 text-text-000 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          readOnly={saving}
                          value={draft}
                          onChange={(event) => setDraft(event.target.value)}
                        />
                      )}
                      {pptxNewerHead && canRebasePptx && !editError ? (
                        <div
                          role="status"
                          className="flex flex-wrap items-center gap-2 border-t border-border-300 px-3 py-2 text-xs text-text-100"
                        >
                          <span className="min-w-0 flex-1">
                            {t('A newer version was saved while you were editing.')}
                          </span>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => void rebasePptxEdit(pptxNewerHead)}
                          >
                            {t('Apply my edits to the newer version')}
                          </Button>
                        </div>
                      ) : null}
                      {editError ? (
                        <div
                          role="alert"
                          className="flex flex-wrap items-center gap-2 border-t border-border-300 px-3 py-2 text-xs text-destructive"
                        >
                          <span className="min-w-0 flex-1">{editError}</span>
                          {pptxEditing ? null : (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => void copyEditDraft()}
                            >
                              <span key={String(copied)} className="button-feedback">
                                {copied ? t('Copied!') : t('Copy draft')}
                              </span>
                            </Button>
                          )}
                          {pptxNewerHead && canRebasePptx ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => void rebasePptxEdit(pptxNewerHead)}
                            >
                              {t('Apply my edits to the newer version')}
                            </Button>
                          ) : null}
                          {conflictHead ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => {
                                if (!projectId || !managedInspect) return
                                const nextItem = createPreviewFileItemForManagedVersion({
                                  item: previewItem,
                                  version: conflictHead,
                                  projectId,
                                  sessionId: managedInspect.sessionId
                                })
                                applyVersionItem(nextItem, false, () => {
                                  if (pptxEditing) discardPptxEdit()
                                  finishVersionSelection(false)
                                })
                              }}
                            >
                              {t('View latest version')}
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : mode === 'diff' ? (
                    managedInspect &&
                    !managedInspect.canDiff &&
                    managedWorkflow.isSelectedSourceText ? (
                      renderContent ? (
                        <BrowserFileContext.Provider value={browserControls}>
                          <PreviewFileContent
                            imageEditPresentation={imageEditPresentation}
                            onImageEditActionChange={reportImageEditAction}
                            key={previewContentKey}
                            item={contentItem}
                            downloadVersionContext={managedWorkflow.downloadVersionContext}
                            annotationVersionId={annotationVersionId}
                            annotationBlockedByHistoricalVersion={
                              annotationBlockedByHistoricalVersion
                            }
                            annotationVersionPending={annotationVersionPending}
                            activeAnnotations={activeAnnotations}
                            onAddAnnotation={onAddAnnotation}
                            onUpdateAnnotationNote={onUpdateAnnotationNote}
                            onRemoveAnnotation={onRemoveAnnotation}
                            onUndoAnnotation={onUndoAnnotation}
                            onRedoAnnotation={onRedoAnnotation}
                            onAnnotationError={onAnnotationError}
                            onRetry={retryManagedPreview}
                            onPdfReadingPositionChange={reportPdfReadingPosition}
                            pdfProseRegions={pdfProseRegions}
                            pdfProseRegionIdentityKey={pdfProseRegionIdentityKey}
                            onPdfProseRegionsChange={
                              readingContextBindingId && !hidePdfReadingEntry
                                ? reportPdfProseRegions
                                : undefined
                            }
                            onPdfTranslationChange={reportPdfTranslation}
                          />
                        </BrowserFileContext.Provider>
                      ) : null
                    ) : managedWorkflow.diffResult ? (
                      <ManagedVersionDiffContent
                        result={managedWorkflow.diffResult}
                        format={resolvedPreviewItem.format}
                        name={resolvedPreviewItem.name}
                      />
                    ) : managedWorkflow.diffError ? (
                      <ManagedVersionDiffError
                        error={managedWorkflow.diffError}
                        onRetry={managedWorkflow.refreshInspect}
                        onView={managedWorkflow.stopDiff}
                      />
                    ) : (
                      <div className="p-4 text-sm text-text-100">{t('Comparing versions...')}</div>
                    )
                  ) : pptxCompare && managedIdentity && renderContent ? (
                    <PptxVersionCompare
                      item={previewItem}
                      source={previewItem.source ?? 'artifact'}
                      identity={managedIdentity}
                      base={pptxCompare.base}
                      target={pptxCompare.target}
                      onClose={() => setPptxCompare(undefined)}
                    />
                  ) : renderContent &&
                    ((managedWorkflow.uploadPublicationPending && !managedInspect) ||
                      (previewItem.format === 'html' &&
                        !previewItem.selectedVersionId &&
                        !managedNavigationInspect &&
                        managedWorkflow.inspectLoading)) ? (
                    // Staged uploads have no published bytes yet. Opening an unversioned HTML
                    // guest before the initial inspection resolves would discard the user's
                    // first interactions when the confirmed version replaces that guest.
                    <PreviewRuntimeBoundary item={contentItem}>
                      <PreviewLoadingContent />
                    </PreviewRuntimeBoundary>
                  ) : renderContent &&
                    attachmentPreview.preview &&
                    attachmentPreview.preview.status !== 'file' ? (
                    <PackageAttachmentArchivePreview
                      key={previewContentKey}
                      item={contentItem}
                      preview={attachmentPreview.preview}
                      retry={attachmentPreview.retry}
                    />
                  ) : excludedByPackage ? (
                    <PreviewFallbackCard
                      icon={FileWarning}
                      name={previewItem.name}
                      title={t('Preview unavailable')}
                      message={t(
                        'To access this file’s contents, export a new session package with the file included.'
                      )}
                    />
                  ) : renderContent ? (
                    <PptxDraftFrame
                      item={previewItem}
                      source={previewItem.source ?? 'artifact'}
                      state={pptxDraft}
                      preview={pptxDraftPreview}
                      reviewing={reviewingDraft}
                      onReview={() => setReviewedDraftId(pptxDraft.draft?.draftId)}
                      onAccept={() => void acceptPptxDraft()}
                      onReject={() => void pptxDraft.reject()}
                    >
                      <BrowserFileContext.Provider value={browserControls}>
                        <PreviewFileContent
                          imageEditPresentation={imageEditPresentation}
                          onImageEditActionChange={reportImageEditAction}
                          key={previewContentKey}
                          item={contentItem}
                          onImageEditorVersionChange={reportImageEditorVersion}
                          onPinImageSource={() => applyVersionItem(contentItem, true)}
                          downloadVersionContext={managedWorkflow.downloadVersionContext}
                          annotationVersionId={annotationVersionId}
                          annotationBlockedByHistoricalVersion={
                            annotationBlockedByHistoricalVersion
                          }
                          annotationVersionPending={annotationVersionPending}
                          activeAnnotations={activeAnnotations}
                          onAddAnnotation={onAddAnnotation}
                          onUpdateAnnotationNote={onUpdateAnnotationNote}
                          onRemoveAnnotation={onRemoveAnnotation}
                          onUndoAnnotation={onUndoAnnotation}
                          onRedoAnnotation={onRedoAnnotation}
                          onAnnotationError={onAnnotationError}
                          onRetry={retryManagedPreview}
                          onPdfReadingPositionChange={reportPdfReadingPosition}
                          pdfProseRegions={pdfProseRegions}
                          pdfProseRegionIdentityKey={pdfProseRegionIdentityKey}
                          onPdfProseRegionsChange={
                            readingContextBindingId && !hidePdfReadingEntry
                              ? reportPdfProseRegions
                              : undefined
                          }
                          onPdfTranslationChange={reportPdfTranslation}
                        />
                      </BrowserFileContext.Provider>
                    </PptxDraftFrame>
                  ) : null}
                </div>
              </PreviewProvenanceSplit>
              {!showProvenance &&
              renderContent &&
              mode === 'view' &&
              projectId &&
              selectedLiteratureVersion?.hasLiterature ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="artifact-literature-entry"
                  className={`absolute right-3 z-40 gap-1.5 whitespace-nowrap border-border-300/50 bg-bg-000/90 shadow-sm backdrop-blur hover:bg-muted active:bg-bg-200 ${resolvedPreviewItem.format === 'pdf' ? 'bottom-14' : 'bottom-3'}`}
                  aria-label={t('Literature')}
                  onClick={() => updateFileView({ provenanceOpen: true, provenanceTab: 'sources' })}
                >
                  <BookOpen className="size-3.5" aria-hidden="true" />
                  {t('Literature')}
                </Button>
              ) : null}
            </div>
          </ActionMenuTarget>
        </PreviewActionMenuAdapterProvider>
        <ConfirmActionDialog
          open={pendingTranslationLeave !== undefined}
          title={t('Stop translation and close preview?')}
          description={t(
            'Translation will stop when you close this preview. Completed paragraphs ({{done}} / {{total}}) are saved. You can resume when you reopen it.',
            { done: activePdfTranslation?.done ?? 0, total: activePdfTranslation?.total ?? 0 }
          )}
          cancelLabel={t('Continue translating')}
          confirmLabel={t('Stop and close')}
          dismissOnOutside
          testId="stop-pdf-translation-confirmation"
          onCancel={() => setPendingTranslationLeave(undefined)}
          onConfirm={() => {
            const action = pendingTranslationLeave
            setPendingTranslationLeave(undefined)
            activePdfTranslation?.cancel()
            if (action) previewLeaveGuards.runApproved(leaveGuardScope, action)
          }}
        />
        <ConfirmActionDialog
          open={pendingLeaveAction !== undefined}
          title={t('Discard unsaved changes?')}
          description={t('Your unsaved edits to this file will be lost.')}
          cancelLabel={t('Cancel')}
          confirmLabel={t('Discard changes')}
          destructive
          testId="discard-preview-changes-confirmation"
          onCancel={() => setPendingLeaveAction(undefined)}
          onConfirm={() => {
            const action = pendingLeaveAction
            setPendingLeaveAction(undefined)
            // A deferred restore may have become obsolete while the confirmation was open.
            if (!action || previewLeaveGuards.runApproved(leaveGuardScope, action)) discardEdit()
          }}
        />
      </ActionMenuProvider>
    )
  }
)

PreviewFileSurfaceContent.displayName = 'PreviewFileSurfaceContent'

const PreviewFileSurface = forwardRef<PreviewFileSurfaceHandle, PreviewFileSurfaceProps>(
  (props, ref) => (
    <PdfExportProvider>
      <PreviewFileSurfaceContent {...props} ref={ref} />
    </PdfExportProvider>
  )
)
PreviewFileSurface.displayName = 'PreviewFileSurface'

export { PreviewFileSurface }
export type { PreviewFileSurfaceHandle }

import {
  lazy,
  Suspense,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode
} from 'react'
import { LoaderCircle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'
import * as Dialog from '@/components/ui/dialog'
import { dialogPanelClassName } from '@/components/ui/dialog-chrome'
import { ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable'
import { VerticalResizeHandle } from '@/components/ui/vertical-resize-handle'
import { useMediaQuery } from '@/hooks/useMediaQuery'
import { isRemoteWebSurface } from '@/lib/session-package-capabilities'
import { cn } from '@/lib/utils'
import {
  caseAttachmentPreviewPath,
  type CaseAttachmentOpenRequest,
  type CaseAttachmentProgress
} from '../../../../shared/case-attachments'
import {
  PACKAGE_NOTE_FILENAME,
  packageResourceKey,
  resolvePackageNoteLink,
  type PackageAttachmentIndex,
  type PackageResource
} from '../../../../shared/package-attachment'
import { PackageAttachmentBannerView } from '../workspace/PackageAttachmentBanner'
import { createPreviewFileItem } from '../workspace/preview-file-item'
import { getPreviewFormatForFile } from '../workspace/preview-support'

const PreviewFileContent = lazy(() =>
  import('../workspace/previews/PreviewFileContent').then(({ PreviewFileContent }) => ({
    default: PreviewFileContent
  }))
)

type AttachmentFile = PackageAttachmentIndex['files'][number]
type Selection = { file: AttachmentFile } | { resource: PackageResource }
type LoadState =
  | { status: 'loading'; progress?: CaseAttachmentProgress }
  | { status: 'error' }
  | { status: 'ready'; index: PackageAttachmentIndex | null; selection?: Selection }
type RequestState = { requestId: string; scope: string; restoreFileId?: string; load: LoadState }

function defaultAttachment(index: PackageAttachmentIndex | null): Selection | undefined {
  const file =
    index?.files.find((file) => file.name === PACKAGE_NOTE_FILENAME) ??
    index?.files.find((file) => getPreviewFormatForFile(file) !== 'unknown')
  return file ? { file } : undefined
}

type Props = ComponentProps<typeof Dialog.Content> & {
  source?: CaseAttachmentOpenRequest['source']
  collapsedSize: string
  header: ReactNode
  footer?: ReactNode
}

export function CaseAttachmentDialogContent({
  source: requestedSource,
  collapsedSize,
  header,
  footer,
  children,
  ...dialogProps
}: Props): React.JSX.Element {
  const { t } = useTranslation()
  const listId = useId()
  const previewTitleId = useId()
  const wide = useMediaQuery('(min-width: 1024px)')
  const stackedTouchAction = wide ? undefined : 'touch-auto!'
  const previewRef = useRef<HTMLElement>(null)
  const attachmentToggleRef = useRef<HTMLButtonElement>(null)
  const restoreAttachmentToggleFocus = useRef(false)
  const source = isRemoteWebSurface() ? undefined : requestedSource
  const kind = source?.kind
  const id = source?.kind === 'official' ? source.slug : source?.caseId
  const scope = JSON.stringify([kind, id])
  const [activeRequest, setRequest] = useState<RequestState>()
  const request = activeRequest?.scope === scope ? activeRequest : undefined
  if (activeRequest && !request) setRequest(undefined)
  const requestId = request?.requestId
  const restoreFileId = request?.restoreFileId
  const expanded = Boolean(requestId)
  const load = request?.load
  const index = load?.status === 'ready' ? load.index : undefined
  const selection = load?.status === 'ready' ? load.selection : undefined
  const selectedFile = selection && 'file' in selection ? selection.file : undefined
  const selectedResource = selection && 'resource' in selection ? selection.resource : undefined

  useLayoutEffect(() => {
    // Toggling the split layout replaces the button inside the panel group.
    if (restoreAttachmentToggleFocus.current) {
      restoreAttachmentToggleFocus.current = false
      attachmentToggleRef.current?.focus({ preventScroll: true })
    }
  }, [expanded])

  useLayoutEffect(() => {
    if (!requestId || !kind || !id) return
    const api = window.api.caseAttachments
    let pending = true
    let active = true
    let timeout: number | undefined
    const publish = (load: LoadState): void => {
      setRequest((current) => (current?.requestId === requestId ? { ...current, load } : current))
    }
    const stopPolling = (): void => {
      pending = false
      window.clearTimeout(timeout)
    }
    const poll = async (): Promise<void> => {
      const progress = await api.progress({ requestId }).catch(() => null)
      if (!pending) return
      if (progress) publish({ status: 'loading', progress })
      timeout = window.setTimeout(() => void poll(), 300)
    }
    const open = async (): Promise<void> => {
      try {
        const { index } = await api.open({
          requestId,
          source: kind === 'official' ? { kind, slug: id } : { kind, caseId: id }
        })
        const restoredFile = index?.files.find((file) => file.id === restoreFileId)
        if (active)
          publish({
            status: 'ready',
            index,
            selection: restoredFile ? { file: restoredFile } : defaultAttachment(index)
          })
      } catch {
        if (active) publish({ status: 'error' })
      } finally {
        stopPolling()
      }
    }
    if (api) timeout = window.setTimeout(() => void poll(), 300)
    void open()
    return () => {
      active = false
      stopPolling()
      void api?.close({ requestId }).catch(() => undefined)
    }
  }, [id, kind, requestId, restoreFileId])

  const start = (): void => {
    setRequest({ requestId: crypto.randomUUID(), scope, load: { status: 'loading' } })
  }
  const select = (selection: Selection): void => {
    setRequest((current) =>
      current?.requestId === requestId && current?.load.status === 'ready'
        ? { ...current, load: { ...current.load, selection } }
        : current
    )
  }
  const openNoteLink = (destination: string): boolean => {
    const target = index && resolvePackageNoteLink(index, destination)
    if (!target) return false
    previewRef.current?.focus({ preventScroll: true })
    select(target)
    return true
  }
  const progress = load?.status === 'loading' ? load.progress : undefined
  const path =
    requestId && selectedFile
      ? caseAttachmentPreviewPath(requestId, selectedFile.id, selectedFile.sha256)
      : undefined
  const fileItem =
    path && selectedFile
      ? {
          ...createPreviewFileItem({
            id: path,
            sessionId: '',
            path,
            name:
              selectedFile.name === PACKAGE_NOTE_FILENAME
                ? selectedFile.name
                : selectedFile.originalName,
            mimeType: selectedFile.mimeType,
            size: selectedFile.size,
            source: 'caseAttachment'
          }),
          format: getPreviewFormatForFile(selectedFile),
          isPackageNote: selectedFile.name === PACKAGE_NOTE_FILENAME
        }
      : undefined

  return (
    <Dialog.Content
      {...dialogProps}
      data-case-attachments-expanded={expanded}
      className={dialogPanelClassName(
        'flex flex-col overflow-hidden p-0 transition-[width,height] duration-[180ms] ease-out motion-reduce:transition-none [interpolate-size:allow-keywords]',
        expanded ? 'h-[min(920px,94svh)] w-[min(1440px,calc(100vw-2rem))]' : collapsedSize
      )}
    >
      <div
        data-case-dialog-header
        className="relative z-10 max-h-[50%] shrink-0 overflow-y-auto shadow-sm"
      >
        {header}
      </div>
      <ResizablePanelGroup
        key={`${expanded}:${wide}`}
        orientation={wide || !expanded ? 'horizontal' : 'vertical'}
        disabled={!expanded || !wide}
        resizeTargetMinimumSize={{ coarse: 20, fine: 20 }}
        className={cn('min-h-0 flex-1', stackedTouchAction)}
        style={{ height: 'auto' }}
      >
        <ResizablePanel
          defaultSize={wide ? '60%' : '40%'}
          minSize={wide ? '25%' : undefined}
          className={cn('flex min-h-0 flex-col', stackedTouchAction)}
        >
          {source && (
            <PackageAttachmentBannerView
              index={index}
              expanded={expanded}
              listId={listId}
              triggerRef={attachmentToggleRef}
              className={cn(
                'mb-2 max-w-none',
                !wide &&
                  expanded &&
                  'shrink min-h-0 max-h-[60%] flex flex-col [&>div]:min-h-0 [&>div]:flex [&>div]:flex-col [&_h2]:shrink-0 [&_[role=separator]]:shrink-0'
              )}
              selectedKey={
                selectedFile?.id ?? (selectedResource && packageResourceKey(selectedResource))
              }
              onToggle={() => {
                restoreAttachmentToggleFocus.current = true
                if (expanded) setRequest(undefined)
                else start()
              }}
              onOpenFile={(file) => select({ file })}
              onOpenReference={(resource) => select({ resource })}
            />
          )}
          {children}
        </ResizablePanel>
        {expanded && wide && <VerticalResizeHandle aria-label={t('Resize right panel')} />}
        {expanded && (
          <ResizablePanel
            defaultSize={wide ? '40%' : '60%'}
            minSize={wide ? '25%' : undefined}
            className={stackedTouchAction}
            style={{ overflow: 'hidden' }}
          >
            <section
              ref={previewRef}
              tabIndex={-1}
              aria-labelledby={previewTitleId}
              className={cn(
                'flex h-full min-h-0 min-w-0 flex-col overflow-hidden focus-visible:keyboard-focus focus-visible:-outline-offset-2',
                !wide && 'border-t border-border'
              )}
            >
              <h3
                id={previewTitleId}
                className="shrink-0 truncate border-b border-border px-4 py-2.5 text-sm font-semibold"
              >
                {selectedResource?.name ??
                  selectedFile?.resource?.name ??
                  fileItem?.name ??
                  t('File preview')}
              </h3>
              <div className="min-h-0 flex-1 overflow-auto">
                {load?.status === 'loading' ? (
                  <div className="space-y-2 p-4 text-sm text-muted-foreground">
                    <div className="flex items-center gap-2" role="status">
                      <LoaderCircle
                        className="size-4 motion-safe:animate-spin"
                        aria-hidden="true"
                      />
                      {t('Loading attachments…')}
                    </div>
                    {progress && (
                      <progress
                        aria-label={t('Loading attachments…')}
                        className="w-full accent-primary"
                        value={Math.min(progress.completedBytes, progress.totalBytes)}
                        max={progress.totalBytes}
                      />
                    )}
                  </div>
                ) : load?.status === 'error' ? (
                  <div className="p-4">
                    <Alert
                      level="warning"
                      variant="inline"
                      description={t('Could not load case attachments.')}
                      actions={{
                        primary: {
                          label: t('Try again'),
                          onClick: () => {
                            previewRef.current?.focus({ preventScroll: true })
                            start()
                          }
                        }
                      }}
                    />
                  </div>
                ) : fileItem ? (
                  <Suspense
                    fallback={
                      <div role="status" className="p-4 text-sm text-muted-foreground">
                        {t('Preparing preview')}
                      </div>
                    }
                  >
                    <PreviewFileContent
                      item={fileItem}
                      onOpenPackageNoteLink={openNoteLink}
                      onRetry={async () => {
                        if (!requestId) return
                        const current = await window.api.caseAttachments
                          .progress({ requestId })
                          .catch(() => null)
                        // A live lease can retry the file in place. An expired one needs a fresh package.
                        if (!current) {
                          const replacement = crypto.randomUUID()
                          setRequest((state) =>
                            state?.requestId === requestId &&
                            state.load.status === 'ready' &&
                            state.load.selection === selection
                              ? {
                                  requestId: replacement,
                                  scope,
                                  restoreFileId: selectedFile?.id,
                                  load: { status: 'loading' }
                                }
                              : state
                          )
                        }
                      }}
                    />
                  </Suspense>
                ) : (
                  <p className="p-4 text-sm text-muted-foreground">
                    {selectedResource
                      ? t(
                          'This resource is referenced by the case and has no packaged file to preview.'
                        )
                      : index?.files.length || index?.resourceReferences?.length
                        ? t('Select an attachment to preview.')
                        : t('This case has no attachments.')}
                  </p>
                )}
              </div>
            </section>
          </ResizablePanel>
        )}
      </ResizablePanelGroup>
      {footer}
    </Dialog.Content>
  )
}

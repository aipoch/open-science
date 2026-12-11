import {
  lazy,
  Suspense,
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode
} from 'react'
import { LoaderCircle } from 'lucide-react'
import { Tabs } from 'radix-ui'
import { useTranslation } from 'react-i18next'
import { ErrorNotice } from '@/components/error-notice'
import * as Dialog from '@/components/ui/dialog'
import { dialogPanelClassName } from '@/components/ui/dialog-chrome'
import { ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable'
import { VerticalResizeHandle } from '@/components/ui/vertical-resize-handle'
import { useMediaQuery } from '@/hooks/useMediaQuery'
import { isRemoteWebSurface } from '@/lib/session-package-capabilities'
import { resolveIntroductionImage } from '@/lib/package-attachments/use-package-introduction'
import { cn } from '@/lib/utils'
import {
  caseAttachmentPreviewPath,
  type CaseAttachmentOpenRequest,
  type CaseAttachmentProgress
} from '../../../../shared/case-attachments'
import {
  filterInactivePackageIntroduction,
  getPackageIntroduction,
  getPackageIntroductionFormat,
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
const selectionKey = (selection: Selection): string =>
  'file' in selection ? selection.file.id : packageResourceKey(selection.resource)
const selectionName = (selection: Selection, introduction?: AttachmentFile): string =>
  'resource' in selection
    ? selection.resource.name
    : selection.file === introduction
      ? introduction.name
      : (selection.file.resource?.name ?? selection.file.originalName)
type LoadState =
  | { status: 'loading'; progress?: CaseAttachmentProgress }
  | { status: 'error' }
  | {
      status: 'ready'
      index: PackageAttachmentIndex | null
      selection?: Selection
      tabs: Selection[]
    }
type RequestState = {
  requestId: string
  scope: string
  restoreFileId?: string
  restoreTabs?: Selection[]
  load: LoadState
}

function defaultAttachment(index: PackageAttachmentIndex | null): Selection | undefined {
  const file =
    getPackageIntroduction(index) ??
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
  const [linkFocusRequest, setLinkFocusRequest] = useState(0)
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
  const restoreTabs = request?.restoreTabs
  const expanded = Boolean(requestId)
  const load = request?.load
  const index = load?.status === 'ready' ? load.index : undefined
  const selection = load?.status === 'ready' ? load.selection : undefined
  const introduction = getPackageIntroduction(index)
  const tabs = load?.status === 'ready' ? load.tabs : []
  const activeKey = selection && selectionKey(selection)

  useLayoutEffect(() => {
    // Toggling the split layout replaces the button inside the panel group.
    if (restoreAttachmentToggleFocus.current) {
      restoreAttachmentToggleFocus.current = false
      attachmentToggleRef.current?.focus({ preventScroll: true })
    }
  }, [expanded])

  useLayoutEffect(() => {
    if (linkFocusRequest) previewRef.current?.focus({ preventScroll: true })
  }, [linkFocusRequest])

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
        const { index: openedIndex } = await api.open({
          requestId,
          source: kind === 'official' ? { kind, slug: id } : { kind, caseId: id }
        })
        const index = openedIndex && filterInactivePackageIntroduction(openedIndex)
        const introduction = getPackageIntroduction(index)
        const restoredFile = index?.files.find((file) => file.id === restoreFileId)
        const selected = restoredFile ? { file: restoredFile } : defaultAttachment(index)
        const tabs: Selection[] = introduction ? [{ file: introduction }] : []
        if (introduction) {
          for (const tab of restoreTabs ?? []) {
            const file =
              'file' in tab ? index?.files.find((file) => file.id === tab.file.id) : undefined
            const resource =
              'resource' in tab
                ? index?.resourceReferences?.find(
                    (resource) => packageResourceKey(resource) === selectionKey(tab)
                  )
                : undefined
            if (file && file !== introduction) tabs.push({ file })
            if (resource) tabs.push({ resource })
          }
          if (selected && !tabs.some((tab) => selectionKey(tab) === selectionKey(selected)))
            tabs.push(selected)
        }
        if (active)
          publish({
            status: 'ready',
            index,
            selection: selected,
            tabs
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
  }, [id, kind, requestId, restoreFileId, restoreTabs])

  const start = (): void => {
    setRequest({ requestId: crypto.randomUUID(), scope, load: { status: 'loading' } })
  }
  const select = useCallback(
    (selection: Selection): void => {
      setRequest((current) =>
        current?.requestId === requestId && current?.load.status === 'ready'
          ? {
              ...current,
              load: {
                ...current.load,
                selection,
                tabs:
                  introduction &&
                  !current.load.tabs.some((tab) => selectionKey(tab) === selectionKey(selection))
                    ? [...current.load.tabs, selection]
                    : current.load.tabs
              }
            }
          : current
      )
    },
    [introduction, requestId]
  )
  const openNoteLink = useCallback(
    (destination: string): boolean => {
      const target = index && resolvePackageNoteLink(index, destination)
      if (!target) return false
      select(target)
      setLinkFocusRequest((count) => count + 1)
      return true
    },
    [index, select]
  )
  const progress = load?.status === 'loading' ? load.progress : undefined
  const renderSelection = (selection?: Selection): ReactNode => {
    if (!requestId || !selection || !('file' in selection))
      return (
        <p className="p-4 text-sm text-muted-foreground">
          {selection
            ? t('This resource is referenced by the case and has no packaged file to preview.')
            : index?.files.length || index?.resourceReferences?.length
              ? t('Select an attachment to preview.')
              : t('This case has no attachments.')}
        </p>
      )
    const { file } = selection
    const path = caseAttachmentPreviewPath(requestId, file.id, file.sha256)
    const isPackageNote = file === introduction
    const fileItem = {
      ...createPreviewFileItem({
        id: path,
        sessionId: '',
        path,
        name: isPackageNote ? file.name : file.originalName,
        mimeType: file.mimeType,
        size: file.size,
        source: 'caseAttachment'
      }),
      format: isPackageNote
        ? getPackageIntroductionFormat(index) === 'html'
          ? ('html' as const)
          : ('markdown' as const)
        : getPreviewFormatForFile(file),
      isPackageNote
    }
    return (
      <Suspense
        fallback={
          <div role="status" className="p-4 text-sm text-muted-foreground">
            {t('Preparing preview')}
          </div>
        }
      >
        <PreviewFileContent
          item={fileItem}
          caseIntroduction={
            isPackageNote && index
              ? {
                  onOpenLink: openNoteLink,
                  resolveImage: resolveIntroductionImage(index, { requestId })
                }
              : undefined
          }
          onRetry={async () => {
            const current = await window.api.caseAttachments
              .progress({ requestId })
              .catch(() => null)
            // A live lease can retry the file in place. An expired one needs a fresh package.
            if (!current) {
              const replacement = crypto.randomUUID()
              setRequest((state) =>
                state?.requestId === requestId &&
                state.load.status === 'ready' &&
                state.load.selection &&
                selectionKey(state.load.selection) === selectionKey(selection)
                  ? {
                      requestId: replacement,
                      scope,
                      restoreFileId: file.id,
                      restoreTabs: state.load.tabs,
                      load: { status: 'loading' }
                    }
                  : state
              )
            }
          }}
        />
      </Suspense>
    )
  }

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
              selectedKey={activeKey}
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
                {selection ? selectionName(selection, introduction) : t('File preview')}
              </h3>
              <div
                className={cn(
                  'min-h-0 flex-1',
                  introduction && activeKey ? 'flex flex-col' : 'overflow-auto'
                )}
              >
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
                    <ErrorNotice
                      inline
                      description={t('Could not load case attachments.')}
                      primaryButton={{
                        label: t('Try again'),
                        onClick: () => {
                          previewRef.current?.focus({ preventScroll: true })
                          start()
                        }
                      }}
                    />
                  </div>
                ) : introduction && activeKey ? (
                  <Tabs.Root
                    value={activeKey}
                    onValueChange={(value) => {
                      const tab = tabs.find((tab) => selectionKey(tab) === value)
                      if (tab) select(tab)
                    }}
                    className="flex min-h-0 min-w-0 flex-1 flex-col"
                  >
                    <Tabs.List
                      aria-label={t('File preview')}
                      className="flex shrink-0 gap-1 overflow-x-auto border-b border-border p-1"
                    >
                      {tabs.map((tab) => {
                        const name = selectionName(tab, introduction)
                        return (
                          <Tabs.Trigger
                            key={selectionKey(tab)}
                            value={selectionKey(tab)}
                            title={name}
                            className="max-w-48 shrink-0 truncate rounded-md px-2 py-1.5 text-xs font-medium text-muted-foreground hover:bg-muted focus-visible:keyboard-focus focus-visible:-outline-offset-2 data-[state=active]:bg-primary/15 data-[state=active]:text-primary"
                          >
                            {name}
                          </Tabs.Trigger>
                        )
                      })}
                    </Tabs.List>
                    {tabs.map((tab) => {
                      const key = selectionKey(tab)
                      const keepMounted = key === introduction.id
                      return (
                        <Tabs.Content
                          key={key}
                          value={key}
                          forceMount={keepMounted || undefined}
                          tabIndex={-1}
                          className="min-h-0 flex-1 overflow-auto data-[state=inactive]:hidden"
                        >
                          {(keepMounted || key === activeKey) && renderSelection(tab)}
                        </Tabs.Content>
                      )
                    })}
                  </Tabs.Root>
                ) : (
                  renderSelection(selection)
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

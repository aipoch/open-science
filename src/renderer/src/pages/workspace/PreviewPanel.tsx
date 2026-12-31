import { createPortal } from 'react-dom'
import {
  panes,
  tabId,
  tabPane,
  previewTab,
  useWorkspaceTabs,
  type WorkspacePane
} from '@/stores/workspace-tabs-store'
import { PaneContentHost, WorkspaceStrip } from './workspace-tab-layout'
import { TabPresentationContext, type PreviewOwnerPorts } from './workspace-tab-presentation'
import {
  OverlayLayerProvider,
  useBlockingOverlaySurface,
  useOverlayLayer
} from '@/components/ui/overlay-layer'
import { annotationTransfers, ANNOTATION_DRAG_TYPE } from './annotations/annotation-transfer'
import { SideChatWorkbenchContent } from './SideChatWorkbench'
import {
  BookOpen,
  Clock,
  Compass,
  Cpu,
  FolderOpen,
  Globe2,
  MessageSquare,
  Play,
  Store,
  X
} from 'lucide-react'
import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { PanelImperativeHandle, PanelSize } from 'react-resizable-panels'

import { dialogOverlayClassName, dialogPanelClassName } from '@/components/ui/dialog-chrome'
import { ActionMenuProvider, ActionMenuTarget } from '@/components/action-menu'
import { ResizablePanel } from '@/components/ui/resizable'
import { cn } from '@/lib/utils'
import { errorDetail } from '@/lib/error-detail'
import { Alert } from '@/components/ui/alert'
import { useSessionStore } from '@/stores/session-store'
import { useNavigationStore } from '@/stores/navigation-store'
import type {
  PreviewFileItem,
  PreviewItem,
  PreviewSourceItem,
  PreviewToolItem
} from '@/stores/preview-workbench-contract'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import { workbenchPreviewGuardScope } from '@/stores/preview-leave-guard'

import { PackageResourceImportStatus } from './PackageResourceImportStatus'
import { ExtensionPreservingFileName } from './ExtensionPreservingFileName'
import { FileTypeIcon } from './file-type-icon'
import { PreviewFileSurface, type PreviewFileSurfaceHandle } from './PreviewFileSurface'
import {
  createPreviewTabActionBindings,
  getPreviewTabActionRecipe,
  PREVIEW_TAB_ACTION_CATALOG,
  PreviewTabActionError,
  type PreviewTabActionCommand,
  type PreviewTabActionContext,
  type PreviewTabActionDeps
} from './preview-tab-actions'
import { PreviewFileContent } from './previews/PreviewFileContent'
import { BrowserPaneContext } from '@/components/browser/browser-file-context'
import { SourceWebPreview } from './previews/SourceWebPreview'
import { VideoPreviewPresentation } from './previews/video-preview-presentation'
import type { PreviewAnnotationPort, PreviewInteractionPort } from './previews/preview-types'
import { PreviewToolContent } from './previews/PreviewToolContent'
import {
  LibraryReferenceActionsContext,
  useLibraryReferenceActions
} from './previews/library-reference-actions'
import type { RestoredPlanResponder } from './session-plan/SessionPlanSurfaces'
import { useHorizontalScrollFade } from './use-horizontal-scroll-fade'
import {
  PreviewPdfOwnerContext,
  usePdfContextAction,
  type PreviewPdfOwner
} from './use-pdf-context-action'
import { requestComposerFocus } from './composer-focus-events'

type PreviewPanelProps = PreviewInteractionPort & {
  children?: React.ReactNode
  isMobile?: boolean
  panelRef: React.Ref<PanelImperativeHandle>
  defaultSize: string
  minSize: string
  onResize: (panelSize: PanelSize, previousPanelSize: PanelSize | undefined) => void
  restoredPlanResponder?: RestoredPlanResponder
  onPdfContextError?: (message: string | null) => void
}

type PreviewPanelSurfaceProps = PreviewInteractionPort & {
  className?: string
  restoredPlanResponder?: RestoredPlanResponder
  onPdfContextError?: (message: string | null) => void
}

// Renders the active tab's content, or an empty state when nothing is previewed yet.
const PreviewActiveContent = ({
  item,
  isActive = true,
  restoredPlanResponder,
  ...annotationPort
}: {
  item: PreviewItem | undefined
  isActive?: boolean
  restoredPlanResponder?: RestoredPlanResponder
} & PreviewAnnotationPort): React.JSX.Element | null => {
  const { t } = useTranslation()

  if (!item) {
    return (
      <div className="flex size-full items-center justify-center text-[12px] text-text-300">
        {t('No preview content')}
      </div>
    )
  }

  if (item.type === 'tool' && item.toolKind === 'side-chat')
    return <SideChatWorkbenchContent item={item} />

  if (item.type === 'tool') {
    return (
      <PreviewToolContent
        item={item}
        isActive={isActive}
        restoredPlanResponder={restoredPlanResponder}
      />
    )
  }

  return item.type === 'file' ? <PreviewFileContent item={item} {...annotationPort} /> : null
}

const previewCardClassName =
  'flex h-full min-h-0 w-full flex-col overflow-hidden rounded-md bg-bg-000 shadow-card'

// Leave room for the card's shadow ring above the resizable pane's clipping edge.
const previewHostClassName = (item: PreviewItem): string | undefined => {
  if (item.type === 'tool' && item.toolKind !== 'package-guide') return undefined
  const packageCard =
    item.type === 'tool' || (item.type === 'file' && item.source === 'packageAttachment')
  return packageCard ? 'flex flex-col px-2 pb-0.5' : 'pl-2 pr-1 pb-0.5'
}

const previewTabClassName =
  'group flex h-8 max-w-[160px] shrink-0 items-center gap-1.5 rounded-md pl-2 pr-1 text-[12px] transition-colors'

const getPreviewTabId = (itemId: string): string => `preview-tab-${encodeURIComponent(itemId)}`
const getPreviewPanelId = (itemId: string): string => `preview-panel-${encodeURIComponent(itemId)}`
const PREVIEW_MODAL_FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
const PREVIEW_TAB_EDGE_INSET = 8

const PreviewTabActionTarget = ({
  item,
  tabCount,
  pdfPageCount,
  retryPendingKeys,
  onPdfContextError,
  onFileActionSuccess,
  onLinkReadingContext,
  onUnlinkReadingContext,
  children
}: {
  item: PreviewItem
  tabCount: number
  pdfPageCount?: number
  retryPendingKeys?: ReadonlySet<string>
  onPdfContextError?: (message: string | null) => void
  onFileActionSuccess?: (command: PreviewTabActionCommand, item: PreviewItem) => void
  onLinkReadingContext?: PreviewInteractionPort['onLinkReadingContext']
  onUnlinkReadingContext?: PreviewInteractionPort['onUnlinkReadingContext']
  children: React.ReactElement
}): React.JSX.Element => {
  const composerFocusRequestedRef = useRef(false)
  const activateItem = usePreviewWorkbenchStore((state) => state.activateItem)
  const removeItem = usePreviewWorkbenchStore((state) => state.removeItem)
  const removeOtherItems = usePreviewWorkbenchStore((state) => state.removeOtherItems)
  const activeProjectId = useNavigationStore((state) => state.activeProjectId)
  const { action: availablePdfAction } = usePdfContextAction(
    item.type === 'file' ? item : undefined,
    onPdfContextError,
    { link: onLinkReadingContext, unlink: onUnlinkReadingContext }
  )
  const pdfAction =
    availablePdfAction?.state === 'remove' || (pdfPageCount ?? 0) > 1
      ? availablePdfAction
      : undefined
  const context: PreviewTabActionContext = {
    tabCount,
    retryPendingKeys,
    pdfContextPending: pdfAction?.pending,
    ...(pdfAction && !pdfAction.disabled ? { pdfContext: pdfAction.state } : {})
  }
  const stageLocalPath = window.api.uploads?.stageLocalPath
  const deps: PreviewTabActionDeps = {
    viewSession: (item) => {
      if (item.projectId)
        useNavigationStore.getState().openSession(item.projectId, item.sessionId, 'user')
    },
    closeTab: removeItem,
    closeOtherTabs: removeOtherItems,
    saveManagedFile: (request) => window.api.saveManagedFile(request),
    copyText: (text) => navigator.clipboard.writeText(text),
    stageLocalPath: stageLocalPath ? (request) => stageLocalPath(request) : undefined,
    togglePdfContext:
      pdfAction && !pdfAction.disabled && item.type === 'file'
        ? () => {
            // Linking also enters reading view; the focus override below preserves that handoff.
            activateItem(item.id, undefined, pdfAction.run)
          }
        : undefined,
    activeProjectId
  }
  const bindings = createPreviewTabActionBindings(context, deps)
  const successAwareBindings = onFileActionSuccess
    ? {
        ...bindings,
        download: {
          ...bindings.download,
          execute: async (invocation: PreviewItem) => {
            await bindings.download?.execute(invocation)
            onFileActionSuccess('download', invocation)
          }
        },
        'copy-path': {
          ...bindings['copy-path'],
          execute: async (invocation: PreviewItem) => {
            await bindings['copy-path']?.execute(invocation)
            onFileActionSuccess('copy-path', invocation)
          }
        },
        'save-as-artifact': {
          ...bindings['save-as-artifact'],
          execute: async (invocation: PreviewItem) => {
            await bindings['save-as-artifact']?.execute(invocation)
            onFileActionSuccess('save-as-artifact', invocation)
          }
        }
      }
    : bindings
  const pdfContextBinding = successAwareBindings['toggle-pdf-context']
  const focusAwareBindings = pdfContextBinding
    ? {
        ...successAwareBindings,
        'toggle-pdf-context': {
          ...pdfContextBinding,
          execute: (invocation: PreviewItem) => {
            composerFocusRequestedRef.current = pdfAction?.state !== 'remove'
            return pdfContextBinding.execute(invocation)
          }
        }
      }
    : successAwareBindings

  return (
    <ActionMenuTarget<PreviewTabActionCommand, PreviewItem>
      targetId={`preview-tab:${item.id}`}
      identityKey={JSON.stringify([
        item.id,
        item.type,
        item.type === 'file' ? item.path : null,
        item.type === 'file' ? (item.selectedVersionId ?? null) : null
      ])}
      catalog={PREVIEW_TAB_ACTION_CATALOG}
      recipe={getPreviewTabActionRecipe(item, context)}
      bindings={focusAwareBindings}
      invocation={item}
      onRestoreFocus={() => {
        const composerFocusRequested = composerFocusRequestedRef.current
        composerFocusRequestedRef.current = false
        if (!composerFocusRequested) {
          const activeId = usePreviewWorkbenchStore.getState().activeItemId
          const target =
            document.getElementById(getPreviewTabId(item.id)) ??
            (activeId ? document.getElementById(getPreviewTabId(activeId)) : null)
          if (target) target.focus()
          else requestComposerFocus()
        }
      }}
      asChild
    >
      {children}
    </ActionMenuTarget>
  )
}

// Scrolls only when the complete tab falls outside the tab list's padded visible bounds.
const scrollPreviewTabIntoView = (
  tabList: HTMLElement,
  tab: HTMLElement,
  behavior: ScrollBehavior
): void => {
  const tabListRect = tabList.getBoundingClientRect()
  if (tabListRect.width <= PREVIEW_TAB_EDGE_INSET * 2) return

  const tabRect = tab.getBoundingClientRect()
  const visibleLeft = tabListRect.left + PREVIEW_TAB_EDGE_INSET
  const visibleRight = tabListRect.right - PREVIEW_TAB_EDGE_INSET
  let offset = 0

  if (tabRect.left < visibleLeft) offset = tabRect.left - visibleLeft
  else if (tabRect.right > visibleRight) offset = tabRect.right - visibleRight
  if (offset === 0) return

  tabList.scrollTo({ left: tabList.scrollLeft + offset, behavior })
}

// One tab owns activation/keyboard behavior while its sibling close button preserves quick removal.
const PreviewTab = ({
  tab,
  isActive,
  containerRef,
  tabRef,
  tabCount,
  pdfPageCount,
  retryPendingKeys,
  onPdfContextError,
  onFileActionSuccess,
  onLinkReadingContext,
  onUnlinkReadingContext,
  onActivate,
  onClose,
  onKeyDown
}: {
  tab: PreviewItem
  isActive: boolean
  containerRef: (element: HTMLDivElement | null) => void
  tabRef: (element: HTMLButtonElement | null) => void
  tabCount: number
  pdfPageCount?: number
  retryPendingKeys?: ReadonlySet<string>
  onPdfContextError?: (message: string | null) => void
  onFileActionSuccess?: (command: PreviewTabActionCommand, item: PreviewItem) => void
  onLinkReadingContext?: PreviewInteractionPort['onLinkReadingContext']
  onUnlinkReadingContext?: PreviewInteractionPort['onUnlinkReadingContext']
  onActivate: (id: string) => void
  onClose: (id: string) => boolean
  onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => void
}): React.JSX.Element => {
  const { t } = useTranslation()
  const dragHoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const clearDragHover = (): void => {
    clearTimeout(dragHoverTimer.current)
    dragHoverTimer.current = undefined
  }
  useEffect(() => () => clearTimeout(dragHoverTimer.current), [tab.id])
  const artifactSessionId =
    tab.type === 'tool' && tab.toolKind === 'session-artifacts' ? tab.sessionId : undefined
  const artifactSessionTitle = useSessionStore((state) =>
    artifactSessionId
      ? state.sessions.find((session) => session.id === artifactSessionId)?.title
      : undefined
  )
  const isGuide = tab.type === 'tool' && tab.toolKind === 'package-guide'
  const multipleGuides = usePreviewWorkbenchStore(
    (state) =>
      isGuide &&
      state.items.some(
        (item) => item.id !== tab.id && item.type === 'tool' && item.toolKind === 'package-guide'
      )
  )
  const guideSource = useSessionStore((state) =>
    isGuide && multipleGuides
      ? state.sessions.find((session) => session.id === tab.sessionId)?.title
      : undefined
  )
  const browser = usePreviewWorkbenchStore(
    (state) => state.items.find((item) => item.id === tab.id)?.browser
  )
  const current = browser?.current
  const webTitle =
    current?.document.kind === 'web'
      ? current.title &&
        current.title !== current.document.url &&
        !current.title.startsWith((URL.parse(current.document.url)?.host ?? '') + '/')
        ? current.title
        : tab.type === 'source' && tab.url
          ? tab.title
          : current.document.url
      : undefined
  const tabTitle = isGuide
    ? guideSource
      ? t('Session package guide · {{title}}', { title: guideSource })
      : t('Session package guide')
    : (webTitle ??
      (tab.type === 'tool' && tab.toolKind === 'side-chat'
        ? t('Side chat')
        : tab.type === 'tool' && tab.toolKind === 'schedule'
          ? t('Schedule')
          : tab.type === 'tool' && tab.toolKind === 'library'
            ? t('Library')
            : tab.type === 'tool' && tab.toolKind === 'files'
              ? t('Files')
              : artifactSessionId
                ? t('Artifacts · {{title}}', {
                    title:
                      artifactSessionTitle ||
                      t('Session {{id}}', { id: artifactSessionId.slice(0, 8) })
                  })
                : tab.type === 'tool' && tab.toolKind === 'marketplace'
                  ? t('Resource center')
                  : tab.title))

  return (
    <div
      ref={containerRef}
      role="presentation"
      className={cn(
        previewTabClassName,
        isActive ? 'bg-bg-300 text-text-000' : 'text-text-300 hover:bg-bg-200 hover:text-text-100'
      )}
    >
      <PreviewTabActionTarget
        item={
          current && current.document.kind !== 'file' && tab.type === 'file'
            ? {
                ...tab,
                type: 'source',
                url: current.document.kind === 'web' ? current.document.url : '',
                title: tabTitle
              }
            : tab
        }
        tabCount={tabCount}
        pdfPageCount={pdfPageCount}
        retryPendingKeys={retryPendingKeys}
        onPdfContextError={onPdfContextError}
        onFileActionSuccess={onFileActionSuccess}
        onLinkReadingContext={onLinkReadingContext}
        onUnlinkReadingContext={onUnlinkReadingContext}
      >
        <button
          ref={tabRef}
          type="button"
          role="tab"
          id={getPreviewTabId(tab.id)}
          aria-controls={getPreviewPanelId(tab.id)}
          aria-selected={isActive}
          aria-keyshortcuts="Delete Backspace"
          tabIndex={isActive ? 0 : -1}
          className="flex min-w-0 items-center gap-1 self-stretch rounded-md px-1 text-left focus-visible:keyboard-focus focus-visible:-outline-offset-2"
          onClick={() => onActivate(tab.id)}
          onDragOver={(event) => {
            const transfer = annotationTransfers.read()
            if (
              !event.dataTransfer.types.includes(ANNOTATION_DRAG_TYPE) ||
              tab.type !== 'tool' ||
              tab.toolKind !== 'side-chat' ||
              transfer?.parentSessionId !== tab.sessionId ||
              transfer.projectId !== tab.projectId
            )
              return
            event.preventDefault()
            if (!isActive && dragHoverTimer.current === undefined)
              dragHoverTimer.current = setTimeout(() => {
                dragHoverTimer.current = undefined
                if (annotationTransfers.read() === transfer) onActivate(tab.id)
              }, 500)
          }}
          onDragLeave={clearDragHover}
          onDrop={(event) => {
            clearDragHover()
            event.preventDefault()
          }}
          onKeyDown={onKeyDown}
          title={webTitle ? tabTitle + ' · ' + tab.title : tabTitle}
        >
          {webTitle ? (
            <Globe2 className="size-3.5 shrink-0" aria-hidden="true" />
          ) : tab.type === 'file' ? (
            <FileTypeIcon name={tab.name} mimeType={tab.mimeType} />
          ) : tab.type === 'source' ? (
            <Globe2
              data-source-preview-tab-icon=""
              className="size-3.5 shrink-0"
              aria-hidden="true"
            />
          ) : isGuide ? (
            <Compass className="size-3.5 shrink-0" aria-hidden="true" />
          ) : tab.toolKind === 'files' ? (
            <FolderOpen className="size-3.5 shrink-0" aria-hidden="true" />
          ) : tab.toolKind === 'schedule' ? (
            <Clock className="size-3.5 shrink-0" aria-hidden="true" />
          ) : tab.toolKind === 'compute' ? (
            <Cpu className="size-3.5 shrink-0" strokeWidth={2} aria-hidden="true" />
          ) : tab.toolKind === 'marketplace' ? (
            <Store className="size-3.5 shrink-0" aria-hidden="true" />
          ) : tab.toolKind === 'side-chat' ? (
            <MessageSquare className="size-3.5 shrink-0" aria-hidden="true" />
          ) : tab.toolKind === 'replay' ? (
            <Play className="size-3.5 shrink-0" aria-hidden="true" />
          ) : tab.toolKind === 'notebook' || tab.toolKind === 'library' ? (
            <BookOpen className="size-3.5 shrink-0" strokeWidth={2} aria-hidden="true" />
          ) : null}
          {tab.type === 'file' && !webTitle ? (
            <ExtensionPreservingFileName name={tab.name} />
          ) : (
            <span className="min-w-0 truncate">{tabTitle}</span>
          )}
        </button>
      </PreviewTabActionTarget>
      <button
        type="button"
        data-preview-close={tabTitle}
        aria-label={t('Close preview of {{title}}', { title: tabTitle })}
        title={t('Close preview of {{title}}', { title: tabTitle })}
        tabIndex={isActive ? 0 : -1}
        className={cn(
          'flex size-5 shrink-0 items-center justify-center rounded-sm hover:bg-bg-000/60 focus-visible:keyboard-focus focus-visible:-outline-offset-2',
          isActive ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
        )}
        onClick={() => onClose(tab.id)}
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  )
}

// Horizontal, scrollable strip of every file the user has asked to preview this session.
const PreviewTabBar = ({
  tabs,
  pdfPageCounts,
  retryPendingKeys,
  activeItemId,
  onActivate,
  onClose,
  onPdfContextError,
  onFileActionSuccess,
  onLinkReadingContext,
  onUnlinkReadingContext
}: {
  tabs: PreviewItem[]
  pdfPageCounts: ReadonlyMap<PreviewFileItem, number>
  retryPendingKeys?: ReadonlySet<string>
  activeItemId: string | undefined
  onActivate: (id: string) => void
  onClose: (id: string) => boolean
  onPdfContextError?: (message: string | null) => void
  onFileActionSuccess?: (command: PreviewTabActionCommand, item: PreviewItem) => void
  onLinkReadingContext?: PreviewInteractionPort['onLinkReadingContext']
  onUnlinkReadingContext?: PreviewInteractionPort['onUnlinkReadingContext']
}): React.JSX.Element => {
  const tabListFadeRef = useHorizontalScrollFade<HTMLDivElement>()
  const tabListRef = useRef<HTMLDivElement | null>(null)
  const attachTabListRef = useCallback(
    (node: HTMLDivElement | null): void => {
      tabListRef.current = node
      tabListFadeRef(node)
    },
    [tabListFadeRef]
  )
  const tabContainerRefs = useRef<Array<HTMLDivElement | null>>([])
  const { t } = useTranslation()
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])

  const scrollActiveTabIntoView = useCallback(
    (behavior: ScrollBehavior): void => {
      const tabList = tabListRef.current
      if (!tabList) return

      const activeIndex = tabs.findIndex((tab) => tab.id === activeItemId)
      const activeTab = activeIndex === -1 ? null : tabContainerRefs.current[activeIndex]
      if (activeTab) scrollPreviewTabIntoView(tabList, activeTab, behavior)
    },
    [activeItemId, tabListRef, tabs]
  )

  // External activation keeps the selected tab visible without moving keyboard focus.
  useEffect(() => {
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
    scrollActiveTabIntoView(reduceMotion ? 'auto' : 'smooth')
  }, [scrollActiveTabIntoView])

  // Panel expansion and drag-resizing can clip an unchanged active tab, so recheck on width changes.
  useEffect(() => {
    const tabList = tabListRef.current
    if (!tabList || typeof ResizeObserver === 'undefined') return

    let previousWidth = tabList.getBoundingClientRect().width
    const observer = new ResizeObserver(() => {
      const nextWidth = tabList.getBoundingClientRect().width
      if (nextWidth === previousWidth) return

      previousWidth = nextWidth
      scrollActiveTabIntoView('auto')
    })
    observer.observe(tabList)

    return () => observer.disconnect()
  }, [scrollActiveTabIntoView, tabListRef])

  const moveToTab = (index: number): void => {
    const tab = tabs[index]
    if (!tab) return

    onActivate(tab.id)
    tabRefs.current[index]?.focus()
  }

  const closeTab = (index: number): boolean => {
    const tab = tabs[index]
    if (!tab || !onClose(tab.id)) return false
    const fallbackIndex =
      tab.id === activeItemId
        ? index < tabs.length - 1
          ? index + 1
          : index - 1
        : tabs.findIndex((item) => item.id === activeItemId)
    if (fallbackIndex >= 0) moveToTab(fallbackIndex)
    else requestComposerFocus()
    return true
  }

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const lastIndex = tabs.length - 1
    let nextIndex: number | undefined

    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      closeTab(index)
      return
    }

    if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length
    if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length
    if (event.key === 'Home') nextIndex = 0
    if (event.key === 'End') nextIndex = lastIndex
    if (nextIndex === undefined) return

    event.preventDefault()
    moveToTab(nextIndex)
  }

  return (
    <div
      ref={attachTabListRef}
      data-testid="preview-tab-strip"
      className="scrollbar-auto-hide scroll-fade-x flex min-w-0 flex-1 basis-0 shrink-0 items-center gap-1 overflow-x-auto pb-2"
    >
      {/* Keep sibling close buttons outside the tablist's accessible ownership. */}
      <div
        role="tablist"
        aria-label={t('Open previews')}
        aria-orientation="horizontal"
        aria-owns={tabs.map((tab) => getPreviewTabId(tab.id)).join(' ')}
        className="sr-only"
      />
      {tabs.map((tab, index) => (
        <PreviewTab
          key={tab.id}
          tab={tab}
          isActive={tab.id === activeItemId}
          containerRef={(element) => {
            tabContainerRefs.current[index] = element
          }}
          tabRef={(element) => {
            tabRefs.current[index] = element
          }}
          tabCount={tabs.length}
          pdfPageCount={tab.type === 'file' ? pdfPageCounts.get(tab) : undefined}
          retryPendingKeys={retryPendingKeys}
          onPdfContextError={onPdfContextError}
          onFileActionSuccess={onFileActionSuccess}
          onLinkReadingContext={onLinkReadingContext}
          onUnlinkReadingContext={onUnlinkReadingContext}
          onActivate={onActivate}
          onClose={() => closeTab(index)}
          onKeyDown={(event) => handleTabKeyDown(event, index)}
        />
      ))}
    </div>
  )
}

// Shared modal behavior for surfaces that switch between panel and modal layout without
// remounting: Escape closes, Tab traps focus inside, body scroll locks, and closing returns
// focus to the owning tab. Escape is ignored while focus lives outside the surface (e.g. a
// portaled dialog above it) so nested overlays close one layer at a time.
const usePreviewModalSurface = ({
  isOpen,
  onClose,
  surfaceRef,
  itemId
}: {
  isOpen: boolean
  onClose: () => void
  surfaceRef: React.RefObject<HTMLElement | null>
  itemId: string
}): React.KeyboardEventHandler<HTMLElement> | undefined => {
  useBlockingOverlaySurface(surfaceRef, isOpen, { inlineModal: true })

  useEffect(() => {
    if (!isOpen) return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    surfaceRef.current?.focus()
    return () => {
      document.body.style.overflow = previousOverflow
      document.getElementById(getPreviewTabId(itemId))?.focus()
    }
  }, [isOpen, surfaceRef, itemId])

  if (!isOpen) return undefined

  return (event): void => {
    const surface = event.currentTarget
    // Portaled menus handle their own keys before this surface or its mobile sheet.
    if (event.defaultPrevented || event.nativeEvent.isComposing) return
    if (!surface.contains(event.target as Node)) {
      if (event.key === 'Escape') event.stopPropagation()
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }
    if (event.key !== 'Tab') return

    const focusable = Array.from(
      surface.querySelectorAll<HTMLElement>(PREVIEW_MODAL_FOCUSABLE_SELECTOR)
    ).filter((element) => !element.closest('[inert], [hidden]'))
    if (focusable.length === 0) {
      event.preventDefault()
      surface.focus()
      return
    }

    const first = focusable[0]
    const last = focusable.at(-1)
    if (
      event.shiftKey &&
      (document.activeElement === surface || document.activeElement === first)
    ) {
      event.preventDefault()
      last?.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first?.focus()
    }
  }
}

const ExpandablePreviewPanel = ({
  item,
  expanded,
  onRestore,
  children
}: {
  item: PreviewFileItem
  expanded: boolean
  onRestore: () => void
  children: React.ReactNode
}): React.JSX.Element => {
  const { t } = useTranslation()
  const surfaceRef = useRef<HTMLElement | null>(null)
  // Stack above the host surface (e.g. the z-60 mobile preview sheet) instead of resetting to 40.
  const parentLayer = useOverlayLayer()

  const onKeyDown = usePreviewModalSurface({
    isOpen: expanded,
    onClose: onRestore,
    surfaceRef,
    itemId: item.id
  })

  return (
    <OverlayLayerProvider value={expanded ? parentLayer + 20 : parentLayer}>
      {expanded ? (
        <div
          aria-hidden="true"
          data-state="open"
          className={`${dialogOverlayClassName} cursor-default`}
          style={{ zIndex: parentLayer + 19 }}
          onClick={onRestore}
        />
      ) : null}
      <section
        ref={surfaceRef}
        onKeyDown={onKeyDown}
        data-testid="preview-card"
        role={expanded ? 'dialog' : 'tabpanel'}
        aria-modal={expanded || undefined}
        aria-label={expanded ? t('Preview {{title}}', { title: item.title }) : undefined}
        id={expanded ? undefined : getPreviewPanelId(item.id)}
        aria-labelledby={expanded ? undefined : getPreviewTabId(item.id)}
        tabIndex={-1}
        style={expanded ? { zIndex: parentLayer + 20 } : undefined}
        data-state={expanded ? 'open' : undefined}
        className={
          expanded
            ? dialogPanelClassName(
                'box-border flex h-[90vh] w-[90vw] max-h-[calc(100svh-2rem)] max-w-[calc(100vw-2rem)] min-h-0 min-w-0 flex-col overflow-hidden overscroll-contain p-0'
              )
            : previewCardClassName
        }
      >
        {children}
      </section>
    </OverlayLayerProvider>
  )
}

// The same surface switches between panel and modal layout so stateful renderers never remount.
const PreviewFilePanel = ({
  item,
  contentKey,
  onPdfPageCountChange,
  onClose,
  onPdfContextError,
  ...annotationPort
}: {
  item: PreviewFileItem
  contentKey: string
  onPdfPageCountChange: (item: PreviewFileItem, pageCount: number | undefined) => void
  onClose: (id: string) => boolean
  onPdfContextError?: (message: string | null) => void
} & PreviewInteractionPort): React.JSX.Element => {
  const [isFullScreenOpen, setIsFullScreenOpen] = useState(false)
  const previewSurfaceRef = useRef<PreviewFileSurfaceHandle | null>(null)
  const reportPdfPageCount = useCallback(
    (pageCount: number | undefined): void => onPdfPageCountChange(item, pageCount),
    [item, onPdfPageCountChange]
  )

  const closeFullScreen = useCallback((checkGuard = true): void => {
    if (checkGuard && previewSurfaceRef.current) {
      previewSurfaceRef.current.requestLeave(() => setIsFullScreenOpen(false))
      return
    }
    setIsFullScreenOpen(false)
  }, [])

  const openFullScreen = (): void => {
    setIsFullScreenOpen(true)
  }

  const video = item.format === 'video'
  return (
    <>
      {item.source === 'packageAttachment' &&
        item.projectId &&
        !item.isPackageNote &&
        item.attachmentResource !== null &&
        typeof window.api?.packageAttachments?.resourceStatus === 'function' && (
          <PackageResourceImportStatus key={contentKey} item={item} projectId={item.projectId} />
        )}
      <ExpandablePreviewPanel item={item} expanded={isFullScreenOpen} onRestore={closeFullScreen}>
        <VideoPreviewPresentation.Provider
          value={
            video
              ? {
                  expanded: isFullScreenOpen,
                  toggle: isFullScreenOpen ? closeFullScreen : openFullScreen
                }
              : null
          }
        >
          <PreviewFileSurface
            ref={previewSurfaceRef}
            item={item}
            contentKey={contentKey}
            imageEditPresentation={isFullScreenOpen ? 'expanded-panel' : 'panel'}
            onPdfPageCountChange={reportPdfPageCount}
            // Floating controls inherit the expanded surface layer through portals.
            onClose={isFullScreenOpen ? () => closeFullScreen(true) : () => onClose(item.id)}
            onOpenFullScreen={isFullScreenOpen ? undefined : openFullScreen}
            // The floating surface covers the conversation panel, so a View in context navigation
            // must collapse it for the switched session to become visible. The inline panel keeps
            // its place in the workbench and needs no exit.
            onViewInContextNavigate={isFullScreenOpen ? closeFullScreen : undefined}
            onPdfContextError={onPdfContextError}
            provenanceEntry={isFullScreenOpen ? 'trailing' : 'menu'}
            leaveGuardScope={workbenchPreviewGuardScope(item.projectId, item.id)}
            workbenchConnected
            {...annotationPort}
          />
        </VideoPreviewPresentation.Provider>
      </ExpandablePreviewPanel>
    </>
  )
}

// Tool tabs (files/notebook/reviewer) reuse the same panel/modal layout switch as file previews.
// The expanded state lives in the workbench store because the expand button is rendered by the
// tool content itself (ProjectFilesView), not by this chrome. Overlay/panel stay below z-[60] so
// workspace-level dialogs such as FilePreviewDialog stack above the modal.
// Rendered for every tool tab, active or not, so component state (e.g. the local file browser's
// current directory) survives switching to another tab and back. Inactive panels only get `hidden`;
// returning a different element from this map position would let React unmount the subtree.
const PreviewToolPanel = ({
  item,
  isActive,
  restoredPlanResponder
}: {
  item: PreviewToolItem
  isActive: boolean
  restoredPlanResponder?: RestoredPlanResponder
}): React.JSX.Element => {
  const isExpanded = usePreviewWorkbenchStore(
    (state) => state.expandedToolItemId === item.id && isActive
  )
  const setToolItemExpanded = usePreviewWorkbenchStore((state) => state.setToolItemExpanded)
  const surfaceRef = useRef<HTMLElement | null>(null)

  const closeExpanded = useCallback((): void => {
    setToolItemExpanded(null)
  }, [setToolItemExpanded])

  const parentLayer = useOverlayLayer()

  const onKeyDown = usePreviewModalSurface({
    isOpen: isExpanded,
    onClose: closeExpanded,
    surfaceRef,
    itemId: item.id
  })

  return (
    <OverlayLayerProvider value={isExpanded ? parentLayer + 20 : parentLayer}>
      {isExpanded ? (
        <div
          aria-hidden="true"
          data-state="open"
          className={`${dialogOverlayClassName} cursor-default`}
          style={{ zIndex: parentLayer + 19 }}
          onClick={closeExpanded}
        />
      ) : null}
      <section
        ref={surfaceRef}
        onKeyDown={onKeyDown}
        role={isExpanded ? 'dialog' : 'tabpanel'}
        aria-modal={isExpanded || undefined}
        aria-label={isExpanded ? item.title : undefined}
        id={isExpanded ? undefined : getPreviewPanelId(item.id)}
        aria-labelledby={isExpanded ? undefined : getPreviewTabId(item.id)}
        tabIndex={-1}
        hidden={!isActive && !isExpanded}
        style={isExpanded ? { zIndex: parentLayer + 20 } : undefined}
        data-state={isExpanded ? 'open' : undefined}
        className={
          isExpanded
            ? dialogPanelClassName(
                'box-border flex h-[90vh] w-[90vw] max-h-[calc(100svh-2rem)] max-w-[calc(100vw-2rem)] min-h-0 min-w-0 flex-col overflow-hidden overscroll-contain p-0'
              )
            : item.toolKind === 'package-guide'
              ? previewCardClassName
              : 'scrollbar-auto-hide h-full min-h-0 w-full overflow-y-auto'
        }
      >
        <PreviewActiveContent
          item={item}
          isActive={isActive}
          restoredPlanResponder={restoredPlanResponder}
        />
      </section>
    </OverlayLayerProvider>
  )
}

const PreviewSourcePanel = ({
  item,
  isActive,
  onClose
}: {
  item: PreviewSourceItem
  isActive: boolean
  onClose: (id: string) => void
}): React.JSX.Element => (
  <section
    role="tabpanel"
    id={getPreviewPanelId(item.id)}
    aria-labelledby={getPreviewTabId(item.id)}
    tabIndex={-1}
    hidden={!isActive}
    className={previewCardClassName}
  >
    <SourceWebPreview item={item} isActive={isActive} onClose={() => onClose(item.id)} />
  </section>
)

// Shared workbench surface. Desktop wraps it in a resizable panel; mobile presents the exact same
// tabs and active content inside a bottom sheet.
const PreviewPanelSurface = ({
  className,
  restoredPlanResponder,
  onPdfContextError,
  onLinkReadingContext,
  onUnlinkReadingContext,
  ...annotationPort
}: PreviewPanelSurfaceProps): React.JSX.Element => {
  const presentation = useContext(TabPresentationContext)
  const resolveOwner = presentation?.resolvePreviewOwner
  const libraryActions = useLibraryReferenceActions()
  const [localBody, setLocalBody] = useState<HTMLDivElement | null>(null)
  const { t } = useTranslation()
  const activeProjectId = useNavigationStore((state) => state.activeProjectId)
  const [actionFailure, setActionFailure] = useState<PreviewTabActionError>()
  useEffect(() => setActionFailure(undefined), [activeProjectId])
  const [retryPendingKeys, setRetryPendingKeys] = useState<ReadonlySet<string>>(() => new Set())
  const retryPendingKeysRef = useRef(new Set<string>())
  const clearActionFailure = (command: PreviewTabActionCommand, item: PreviewItem): void => {
    setActionFailure((current) =>
      current &&
      current.projectId === activeProjectId &&
      current.itemId === item.id &&
      current.command === command
        ? undefined
        : current
    )
  }
  const retryAction = async (): Promise<void> => {
    if (
      !actionFailure ||
      retryPendingKeysRef.current.has(actionFailure.retryKey) ||
      actionFailure.projectId !== useNavigationStore.getState().activeProjectId
    )
      return
    retryPendingKeysRef.current.add(actionFailure.retryKey)
    setRetryPendingKeys((current) => new Set(current).add(actionFailure.retryKey))
    try {
      await actionFailure.retry()
      setActionFailure((current) => (current === actionFailure ? undefined : current))
    } catch (error) {
      setActionFailure((current) =>
        current === actionFailure
          ? new PreviewTabActionError(
              actionFailure.command,
              actionFailure.fileName,
              actionFailure.retry,
              error,
              actionFailure.projectId,
              actionFailure.itemId,
              actionFailure.retryKey
            )
          : current
      )
    } finally {
      retryPendingKeysRef.current.delete(actionFailure.retryKey)
      setRetryPendingKeys((current) => {
        if (!current.has(actionFailure.retryKey)) return current
        const next = new Set(current)
        next.delete(actionFailure.retryKey)
        return next
      })
    }
  }

  const items = usePreviewWorkbenchStore((state) => state.items)
  // Object identity invalidates counts when a tab's file/version is replaced. Keep only open tabs;
  // inactive file renderers unmount, but their confirmed counts remain useful in the tab menu.
  const [pdfPageCounts, setPdfPageCounts] = useState<ReadonlyMap<PreviewFileItem, number>>(
    () => new Map()
  )
  const reportPdfPageCount = useCallback(
    (item: PreviewFileItem, pageCount: number | undefined): void => {
      setPdfPageCounts((current) => {
        if (current.get(item) === pageCount) return current
        const next = new Map(current)
        if (pageCount === undefined) next.delete(item)
        else next.set(item, pageCount)
        return next
      })
    },
    []
  )
  useEffect(() => {
    setPdfPageCounts((current) => {
      const next = new Map(
        [...current].filter(([item]) => items.some((openItem) => openItem === item))
      )
      return next.size === current.size ? current : next
    })
  }, [items])
  const activeItemId = usePreviewWorkbenchStore((state) => state.activeItemId)
  const panelState = usePreviewWorkbenchStore((state) => state.panelState)
  const activateItem = usePreviewWorkbenchStore((state) => state.activateItem)
  const removeItem = usePreviewWorkbenchStore((state) => state.removeItem)
  const activeItem = items.find((item) => item.id === activeItemId)
  const portsFor = (
    item: PreviewItem,
    pane?: WorkspacePane,
    activeOnly = false
  ): {
    interactions: PreviewOwnerPorts['interactions']
    pdfOwner?: PreviewPdfOwner | null
    restoredPlanResponder?: RestoredPlanResponder
    libraryReferenceTarget?: PreviewOwnerPorts['libraryReferenceTarget']
  } => {
    if (!resolveOwner || !presentation)
      return {
        interactions: {
          ...annotationPort,
          onPdfContextError,
          onLinkReadingContext,
          onUnlinkReadingContext
        },
        pdfOwner: undefined,
        restoredPlanResponder
      }

    const project = presentation.project
    const key = previewTab(item.id)
    const isCurrent = (): boolean => {
      if (!pane || useNavigationStore.getState().activeProjectId !== project) return false
      const layout = useWorkspaceTabs.getState().projects[project]
      const preview = usePreviewWorkbenchStore.getState()
      const open = preview.items.find(({ id }) => id === item.id)
      return Boolean(
        layout &&
        tabPane(layout, key) === pane &&
        (!activeOnly ||
          (layout[pane].active === key &&
            (pane === 'conversation'
              ? !layout.conversationCollapsed
              : preview.panelState === 'open'))) &&
        open?.type === item.type &&
        (item.type !== 'file' ||
          (open.type === 'file' &&
            open.path === item.path &&
            open.selectedVersionId === item.selectedVersionId &&
            open.mtimeMs === item.mtimeMs))
      )
    }
    return (pane && resolveOwner(item, pane, isCurrent)) || { interactions: {}, pdfOwner: null }
  }
  // Remount replaced file previews and release their renderer-owned resources while collapsed.
  const activeContentKey =
    activeItem?.type === 'file'
      ? JSON.stringify([
          activeItem.id,
          activeItem.source ?? 'artifact',
          activeItem.path,
          activeItem.mimeType ?? null,
          activeItem.size ?? null,
          activeItem.mtimeMs ?? null
        ])
      : (activeItem?.id ?? 'empty')

  const noticePane =
    actionFailure && presentation && tabPane(presentation.layout, previewTab(actionFailure.itemId))
  const noticeTarget = noticePane && presentation?.slots[noticePane].body
  const notice =
    actionFailure && actionFailure.projectId === activeProjectId ? (
      <div
        className="mx-2 my-2 max-h-[50%] shrink-0 overflow-y-auto"
        data-testid="preview-tab-action-error"
      >
        <Alert
          level="warning"
          role="alert"
          title={
            actionFailure.command === 'copy-path'
              ? t('Could not copy the file path.')
              : actionFailure.command === 'download'
                ? t('Could not download this file.')
                : t('Could not save this file as an artifact.')
          }
          description={actionFailure.fileName}
          diagnostics={{ mode: 'visible', text: errorDetail(actionFailure.cause) }}
          actions={{
            primary: {
              label: t('Retry'),
              onClick: () => void retryAction(),
              loading: retryPendingKeys.has(actionFailure.retryKey)
            },
            secondary: { label: t('Close'), onClick: () => setActionFailure(undefined) }
          }}
        />
      </div>
    ) : null
  return (
    <ActionMenuProvider
      testId="preview-tab-context-menu"
      onActionError={(error) => {
        if (error instanceof PreviewTabActionError) {
          // An operation from a previous project can reject after its tabs have unmounted.
          if (error.projectId === useNavigationStore.getState().activeProjectId)
            setActionFailure(error)
        } else console.error('Failed to execute preview tab action', error)
      }}
    >
      <aside
        id={presentation ? undefined : 'right-panel'}
        className={cn(
          'relative flex h-full min-w-0 w-full flex-col overflow-hidden bg-bg-10 py-[0.7px]',
          className
        )}
      >
        {presentation ? (
          panes.map((pane) => (
            <WorkspaceStrip
              key={pane}
              pane={pane}
              renderPreview={(key) => {
                const item = items.find((item) => item.id === tabId(key))
                if (!item) return null
                const { interactions, pdfOwner } = portsFor(item, pane)
                return (
                  <PreviewPdfOwnerContext.Provider value={pdfOwner}>
                    <PreviewTab
                      tab={item}
                      isActive={presentation.layout[pane].active === key}
                      tabCount={items.length}
                      containerRef={() => {}}
                      tabRef={() => {}}
                      pdfPageCount={item.type === 'file' ? pdfPageCounts.get(item) : undefined}
                      retryPendingKeys={retryPendingKeys}
                      onPdfContextError={interactions.onPdfContextError}
                      onFileActionSuccess={clearActionFailure}
                      onLinkReadingContext={interactions.onLinkReadingContext}
                      onUnlinkReadingContext={interactions.onUnlinkReadingContext}
                      onActivate={() => presentation.select(key)}
                      onClose={() => presentation.close(key)}
                      onKeyDown={() => {}}
                    />
                  </PreviewPdfOwnerContext.Provider>
                )
              }}
            />
          ))
        ) : items.length > 0 ? (
          <div
            data-testid="preview-panel-top-bar"
            className="flex min-w-0 w-full shrink-0 items-start pl-2 pr-14"
          >
            <PreviewTabBar
              tabs={items}
              pdfPageCounts={pdfPageCounts}
              retryPendingKeys={retryPendingKeys}
              onFileActionSuccess={clearActionFailure}
              activeItemId={activeItemId}
              onActivate={activateItem}
              onClose={removeItem}
              onPdfContextError={onPdfContextError}
              onLinkReadingContext={onLinkReadingContext}
              onUnlinkReadingContext={onUnlinkReadingContext}
            />
          </div>
        ) : null}
        {notice && noticeTarget ? createPortal(notice, noticeTarget) : notice}
        <div ref={setLocalBody} className="min-h-0 min-w-0 flex-1">
          {!activeItem ? (
            <PreviewActiveContent
              key={activeContentKey}
              item={activeItem}
              restoredPlanResponder={restoredPlanResponder}
            />
          ) : null}
          {items.map((item) => {
            const key = previewTab(item.id)
            const pane = presentation && tabPane(presentation.layout, key)
            const ports = portsFor(item, pane || undefined, true)
            const isActivePanel =
              presentation && pane
                ? presentation.layout[pane].active === key &&
                  (pane === 'conversation'
                    ? !presentation.layout.conversationCollapsed
                    : panelState === 'open')
                : item.id === activeItemId && panelState === 'open'
            const renderContent = (): React.JSX.Element => {
              // Tool panels render at this map position whether active or not, so React keeps the
              // subtree mounted across tab switches.
              if (item.type === 'tool') {
                const panel = (
                  <PreviewToolPanel
                    key={item.id}
                    item={item}
                    isActive={isActivePanel}
                    restoredPlanResponder={ports.restoredPlanResponder}
                  />
                )
                if (item.toolKind !== 'library' || !resolveOwner) return panel
                const target = ports.libraryReferenceTarget
                return (
                  <LibraryReferenceActionsContext.Provider
                    value={libraryActions && target ? { ...libraryActions, ...target } : undefined}
                  >
                    {panel}
                  </LibraryReferenceActionsContext.Provider>
                )
              }

              if (item.type === 'source') {
                if (item.restored && !item.browser?.current && !isActivePanel) return <></>
                // Source frames stay mounted while their tabs exist so browser and failure state survive
                // tab switches. Removing the item still unmounts the whole subtree and releases the page.
                return (
                  <PreviewSourcePanel
                    key={item.id}
                    item={item}
                    isActive={isActivePanel}
                    onClose={removeItem}
                  />
                )
              }

              // Only keep visited HTML alive. Merely restoring a list of files
              // must not execute each inactive document.
              return item.type === 'file' &&
                (isActivePanel || (item.format === 'html' && item.browser?.current)) ? (
                <PreviewFilePanel
                  key={item.id}
                  item={item}
                  contentKey={JSON.stringify([
                    item.id,
                    item.source,
                    item.path,
                    item.mimeType,
                    item.size,
                    item.mtimeMs
                  ])}
                  onPdfPageCountChange={reportPdfPageCount}
                  onClose={(itemId) => {
                    const before = usePreviewWorkbenchStore.getState().items.length
                    removeItem(itemId)
                    return usePreviewWorkbenchStore.getState().items.length < before
                  }}
                  {...ports.interactions}
                />
              ) : (
                <section
                  key={item.id}
                  role="tabpanel"
                  id={getPreviewPanelId(item.id)}
                  aria-labelledby={getPreviewTabId(item.id)}
                  hidden
                />
              )
            }
            return (
              <PaneContentHost
                key={item.id}
                active={isActivePanel}
                className={previewHostClassName(item)}
                target={presentation ? presentation.slots[pane || 'preview'].body : localBody}
              >
                <PreviewPdfOwnerContext.Provider value={ports.pdfOwner}>
                  <BrowserPaneContext.Provider value={!!presentation}>
                    {renderContent()}
                  </BrowserPaneContext.Provider>
                </PreviewPdfOwnerContext.Provider>
              </PaneContentHost>
            )
          })}
        </div>
      </aside>
    </ActionMenuProvider>
  )
}

// Desktop right-side workbench: a tab strip over every previewed file, plus active content.
const PreviewPanel = ({
  children,
  isMobile = false,
  panelRef,
  defaultSize,
  minSize,
  onResize,
  restoredPlanResponder,
  onPdfContextError,
  onLinkReadingContext,
  onUnlinkReadingContext,
  ...annotationPort
}: PreviewPanelProps): React.JSX.Element => {
  const handleResize = (
    panelSize: PanelSize,
    _panelId: string | number | undefined,
    previousPanelSize: PanelSize | undefined
  ): void => {
    if (!isMobile) onResize(panelSize, previousPanelSize)
  }

  return (
    <ResizablePanel
      id="right-panel-resizable"
      // The parent drives expand/collapse in response to store open requests and header toggles.
      panelRef={panelRef}
      defaultSize={defaultSize}
      minSize={isMobile ? '0%' : minSize}
      maxSize={isMobile ? '0%' : undefined}
      disabled={isMobile}
      collapsible
      collapsedSize="0%"
      onResize={handleResize}
    >
      {children ?? (
        <PreviewPanelSurface
          restoredPlanResponder={restoredPlanResponder}
          onPdfContextError={onPdfContextError}
          onLinkReadingContext={onLinkReadingContext}
          onUnlinkReadingContext={onUnlinkReadingContext}
          {...annotationPort}
        />
      )}
    </ResizablePanel>
  )
}

export { PreviewPanel }
export { PreviewPanelSurface }

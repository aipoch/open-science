import { WorkspacePackageDropZone } from '@/components/WorkspacePackageDropZone'
import { PaneContentHost, WorkspacePaneEmpty } from './workspace-tab-layout'
import {
  hasWorkspaceStrip,
  TabPresentationContext,
  useTabPresentation,
  type ResolvePreviewOwner
} from './workspace-tab-presentation'
import { previewLeaveGuards, workbenchPreviewGuardScope } from '@/stores/preview-leave-guard'
import {
  useWorkspaceTabs,
  panePreviewId,
  previewTab,
  sessionTab,
  otherPane,
  type WorkspaceTabs,
  type WorkspacePane
} from '@/stores/workspace-tabs-store'
import { packageGuideId } from '@/lib/package-attachments/package-attachment-actions'
import { usePackageOperationStore } from '@/stores/package-operation-store'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import { animate } from 'motion'
import { PanelLeft, PanelRight } from 'lucide-react'
import { FocusScope } from '@radix-ui/react-focus-scope'
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type {
  GroupImperativeHandle,
  PanelImperativeHandle,
  PanelSize
} from 'react-resizable-panels'

import { useBlockingOverlaySurface } from '@/components/ui/overlay-layer'
import { ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable'
import { VerticalResizeHandle } from '@/components/ui/vertical-resize-handle'
import { cn } from '@/lib/utils'
import { useWorkspaceCloseHandler } from '@/hooks/useCloseActivePaneShortcut'
import { useMediaQuery } from '@/hooks/useMediaQuery'

import { MobilePreviewSheet } from './MobilePreviewSheet'
import { PreviewPanel } from './PreviewPanel'
import type { RestoredPlanResponder } from './session-plan/SessionPlanSurfaces'
import type { PreviewInteractionPort } from './previews/preview-types'

const PANEL_COLLAPSED_SIZE = 0
const PANEL_COLLAPSED_SIZE_CSS = `${PANEL_COLLAPSED_SIZE}%`
const PANEL_COLLAPSED_THRESHOLD = 0.1

const SIDEBAR_PANEL_DEFAULT_SIZE = 16
const SIDEBAR_PANEL_DEFAULT_SIZE_CSS = `${SIDEBAR_PANEL_DEFAULT_SIZE}%`
const SIDEBAR_PANEL_MIN_OPEN_SIZE = 16
const SIDEBAR_TOGGLE_RIGHT_INSET = 38

const PREVIEW_PANEL_DEFAULT_SIZE = 40
const PREVIEW_PANEL_DEFAULT_SIZE_CSS = `${PREVIEW_PANEL_DEFAULT_SIZE}%`
const PREVIEW_PANEL_MIN_OPEN_SIZE = 30
const IMPORT_LAYOUT_KEY = 'open-science:first-session-package-layout'

function claimFirstImport(hasPriorImports: boolean): boolean {
  try {
    if (localStorage.getItem(IMPORT_LAYOUT_KEY)) return false
    localStorage.setItem(IMPORT_LAYOUT_KEY, 'true')
  } catch {
    // Leave the user's split alone if we can't remember the one-time adjustment.
    return false
  }
  return !hasPriorImports
}

function availablePanelWidth(group: HTMLElement): number {
  // Dividers occupy space outside the percentage-based panel allocation.
  return Array.from(group.querySelectorAll(':scope > [data-panel]')).reduce(
    (sum, child) => sum + child.getBoundingClientRect().width,
    0
  )
}

const useNotebookOutputDragWidth = (
  separatorRef: React.RefObject<HTMLDivElement | null>,
  enabled: boolean
): void => {
  useEffect(() => {
    const separator = separatorRef.current
    if (!separator || !enabled) return

    let frozen: HTMLElement[] = []
    const release = (): void => {
      for (const output of frozen) output.style.removeProperty('--notebook-output-drag-width')
      frozen = []
    }
    const sync = (): void => {
      if (separator.dataset.separator !== 'active') {
        release()
        return
      }

      // Read all widths before writing any. The resize library also starts drags in the
      // separator's extended hit area, so follow its actual active state.
      const outputs = separator.parentElement?.querySelectorAll<HTMLElement>(
        '#right-panel details[open] .notebook-large-text-output'
      )
      if (!outputs || frozen.length) return
      const widths = Array.from(outputs, (output) => output.getBoundingClientRect().width)
      outputs.forEach((output, index) => {
        if (widths[index] <= 0) return
        output.style.setProperty('--notebook-output-drag-width', `${widths[index]}px`)
        frozen.push(output)
      })
    }
    const observer = new MutationObserver(sync)
    observer.observe(separator, { attributes: true, attributeFilter: ['data-separator'] })
    window.addEventListener('blur', release)
    window.addEventListener('pointercancel', release, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('blur', release)
      window.removeEventListener('pointercancel', release, true)
      release()
    }
  }, [enabled, separatorRef])
}

const OPEN_DIALOG_SELECTOR =
  '[role="dialog"]:not([data-state="closed"]), [role="alertdialog"]:not([data-state="closed"])'

const panelAnimation = {
  duration: 0.22,
  ease: [0.22, 1, 0.36, 1] as [number, number, number, number]
}

const prefersReducedMotion = (): boolean =>
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true

type ResizablePanelState = 'open' | 'collapsed'
type PanelAnimationDirection = 'opening' | 'closing'

type AnimatedResizablePanelOptions = {
  enabled?: boolean
  panelState: ResizablePanelState
  fillRemainingSpace?: boolean
  isPreview?: boolean
  defaultOpenSize: number
  minOpenSize: number
  requestVersion?: number
  onPanelStateChange: (state: ResizablePanelState) => boolean | void
  applySize?: (
    panel: PanelImperativeHandle,
    percentage: number,
    direction: PanelAnimationDirection
  ) => void
  onPixelWidthChange?: (width: number) => void
  collapseFocusTargetRef: React.RefObject<HTMLButtonElement | null>
}

type AnimatedResizablePanel = {
  animatePanelSize: (percentage: number, direction: PanelAnimationDirection) => void
  animationTarget: number | null
  panelRef: React.RefObject<PanelImperativeHandle | null>
  separatorRef: React.RefObject<HTMLDivElement | null>
  minSize: string
  onResize: (panelSize: PanelSize, previousPanelSize: PanelSize | undefined) => void
}

// Owns the imperative animation lifecycle shared by the two workspace side panels.
const useAnimatedResizablePanel = ({
  enabled = true,
  panelState,
  fillRemainingSpace = false,
  isPreview = false,
  defaultOpenSize,
  minOpenSize,
  requestVersion = 0,
  applySize,
  onPanelStateChange,
  onPixelWidthChange,
  collapseFocusTargetRef
}: AnimatedResizablePanelOptions): AnimatedResizablePanel => {
  const panelRef = useRef<PanelImperativeHandle | null>(null)
  const separatorRef = useRef<HTMLDivElement | null>(null)
  const animationRef = useRef<{ stop: () => void } | null>(null)
  const animationFrameRef = useRef<number | null>(null)
  const animationDirectionRef = useRef<PanelAnimationDirection | null>(null)
  const animationRevisionRef = useRef(0)
  const lastOpenSizeRef = useRef(defaultOpenSize)
  const hasSyncedInitialSizeRef = useRef(false)
  const lastRequest = useRef(requestVersion)
  const [animationTarget, setAnimationTarget] = useState<number | null>(null)

  const animatePanelSize = useCallback(
    (
      targetSize: number,
      direction: PanelAnimationDirection,
      options?: { animate?: boolean }
    ): void => {
      const panel = panelRef.current
      if (!panel) return

      const revision = ++animationRevisionRef.current
      animationRef.current?.stop()
      if (animationFrameRef.current !== null) {
        window.cancelAnimationFrame(animationFrameRef.current)
        animationFrameRef.current = null
      }

      const resizePanel = (size: number): boolean => {
        const currentPanel = panelRef.current

        // Ignore motion callbacks that outlive the panel handle they were created for.
        if (currentPanel !== panel || animationRevisionRef.current !== revision) return false

        const percentage = Number(size.toFixed(3))
        if (applySize) applySize(currentPanel, percentage, direction)
        else currentPanel.resize(`${percentage}%`)
        return true
      }

      const startFromSize = (currentSize: number): void => {
        if (animationRevisionRef.current !== revision) return
        if (
          options?.animate === false ||
          Math.abs(currentSize - targetSize) <= PANEL_COLLAPSED_THRESHOLD ||
          prefersReducedMotion()
        ) {
          resizePanel(targetSize)
          if (direction === 'opening') lastOpenSizeRef.current = targetSize
          animationDirectionRef.current = null
          animationRef.current = null
          setAnimationTarget(null)
          return
        }

        animationDirectionRef.current = direction
        setAnimationTarget(targetSize)
        animationFrameRef.current = window.requestAnimationFrame(() => {
          if (animationRevisionRef.current !== revision) return
          animationFrameRef.current = null
          const nextPanel = panelRef.current
          if (!nextPanel) return

          const nextCurrentSize = nextPanel.getSize().asPercentage
          animationRef.current = animate(nextCurrentSize, targetSize, {
            ...panelAnimation,
            onUpdate: resizePanel,
            onComplete: () => {
              if (animationRevisionRef.current !== revision) return
              const didResize = resizePanel(targetSize)
              if (didResize && direction === 'opening') lastOpenSizeRef.current = targetSize
              animationDirectionRef.current = null
              animationRef.current = null
              setAnimationTarget(null)
            }
          })
        })
      }

      try {
        startFromSize(panel.getSize().asPercentage)
      } catch {
        // react-resizable-panels can expose the handle before its layout is registered.
        animationFrameRef.current = window.requestAnimationFrame(() => {
          if (animationRevisionRef.current !== revision) return
          animationFrameRef.current = null
          const nextPanel = panelRef.current
          if (nextPanel !== panel) return

          try {
            startFromSize(nextPanel.getSize().asPercentage)
          } catch {
            // A detached panel will be synchronized by the next state/layout pass.
          }
        })
      }
    },
    [applySize]
  )

  const onResize = useCallback(
    (panelSize: PanelSize, previousPanelSize: PanelSize | undefined): void => {
      if (!enabled) return
      onPixelWidthChange?.(panelSize.inPixels)

      const isNearCollapsedSize = panelSize.asPercentage <= PANEL_COLLAPSED_THRESHOLD
      const measuredState = isNearCollapsedSize ? 'collapsed' : 'open'
      const animationDirection = animationDirectionRef.current
      const animationState = animationDirection === 'opening' ? 'open' : 'collapsed'
      if (animationDirection && measuredState !== animationState) {
        // Layout measurements can fluctuate during motion without a user resizing the pane.
        const pixelDelta = panelSize.inPixels - (previousPanelSize?.inPixels ?? panelSize.inPixels)
        const isOppositeDrag =
          separatorRef.current?.dataset.separator === 'active' &&
          (animationDirection === 'opening' ? pixelDelta < 0 : pixelDelta > 0)
        if (!isOppositeDrag) return
      }

      // The disabled divider cannot open a collapsed preview. A late layout
      // measurement must not reserve space or persist a spurious open request.
      if (isPreview && !animationDirection && panelState === 'collapsed' && !isNearCollapsedSize) {
        animatePanelSize(0, 'closing', { animate: false })
        return
      }

      if (!isNearCollapsedSize && animationDirection === null) {
        lastOpenSizeRef.current = panelSize.asPercentage
      }

      if (isNearCollapsedSize && document.activeElement === separatorRef.current) {
        collapseFocusTargetRef.current?.focus()
      }

      // Publishing the initial zero measurement would schedule an empty save
      // while the incoming project's preview snapshot is still loading.
      if (isPreview && measuredState === panelState) return
      const accepted = onPanelStateChange(measuredState)
      if (isNearCollapsedSize && accepted === false) {
        animatePanelSize(Math.max(lastOpenSizeRef.current, minOpenSize), 'opening')
      }
    },
    [
      animatePanelSize,
      collapseFocusTargetRef,
      enabled,
      isPreview,
      panelState,
      minOpenSize,
      onPanelStateChange,
      onPixelWidthChange
    ]
  )

  // Synchronize restored state on first layout without introducing an entrance animation.
  useLayoutEffect(() => {
    if (!enabled) {
      animationRevisionRef.current += 1
      animationRef.current?.stop()
      animationRef.current = null
      if (animationFrameRef.current !== null) {
        window.cancelAnimationFrame(animationFrameRef.current)
        animationFrameRef.current = null
      }
      animationDirectionRef.current = null
      // A remounted panel may restore the layout from before the animation finished.
      hasSyncedInitialSizeRef.current = false
      return
    }
    const shouldAnimate =
      hasSyncedInitialSizeRef.current &&
      (!isPreview || panelState === 'collapsed' || requestVersion !== lastRequest.current)
    lastRequest.current = requestVersion
    hasSyncedInitialSizeRef.current = true

    if (panelState === 'collapsed') {
      animatePanelSize(PANEL_COLLAPSED_SIZE, 'closing', { animate: shouldAnimate })
      return
    }

    // The side panels own the initial split. Resizing the center here would reopen
    // a collapsed preview or overwrite its restored size.
    if (fillRemainingSpace && !shouldAnimate) return
    animatePanelSize(Math.max(lastOpenSizeRef.current, minOpenSize), 'opening', {
      animate: shouldAnimate
    })
  }, [
    animatePanelSize,
    enabled,
    fillRemainingSpace,
    isPreview,
    minOpenSize,
    panelState,
    requestVersion
  ])

  useEffect(
    () => () => {
      animationRevisionRef.current += 1
      animationRef.current?.stop()
      if (animationFrameRef.current !== null) {
        window.cancelAnimationFrame(animationFrameRef.current)
      }
    },
    []
  )

  return {
    animatePanelSize,
    panelRef,
    separatorRef,
    animationTarget,
    minSize: animationTarget !== null ? PANEL_COLLAPSED_SIZE_CSS : `${minOpenSize}%`,
    onResize
  }
}

type WorkspacePanelLayout = {
  groupRef: React.RefObject<GroupImperativeHandle | null>
  isMobile: boolean
  mobileSidebar: {
    isOpen: boolean
    open: () => void
    close: () => HTMLElement | null
  }
  sidebar: AnimatedResizablePanel & {
    state: ResizablePanelState
    defaultSize: string
    toggle: () => void
    // Shared between the sidebar header toggle (expanded) and the floating fallback (collapsed);
    // exactly one of them is mounted at a time, so React hands the ref over automatically.
    toggleRef: React.RefObject<HTMLButtonElement | null>
    renderToggle: (inStrip: boolean) => React.ReactNode
  }
  preview: AnimatedResizablePanel & {
    state: ResizablePanelState
    defaultSize: string
    toggle: () => void
    collapse: () => void
    toggleButton: React.ReactNode
  }
}

type PreviewPanelLayoutPort = {
  state: ResizablePanelState
  openRequestVersion: number
  toggle: () => void
  syncState: (state: ResizablePanelState) => boolean
}

// Presents one layout contract to WorkspacePage across desktop and mobile surfaces.
const useWorkspacePanelLayout = (
  previewPort: PreviewPanelLayoutPort,
  mobileSidebarDialogRef: React.RefObject<HTMLDivElement | null>,
  projectId: string,
  tabs: WorkspaceTabs,
  sidebarOpenRequest?: number
): WorkspacePanelLayout => {
  const { t } = useTranslation()
  const [sidebarState, setSidebarState] = useState<ResizablePanelState>('open')
  const sidebarToggleRef = useRef<HTMLButtonElement | null>(null)
  const previewToggleRef = useRef<HTMLButtonElement | null>(null)
  const isMobile = useMediaQuery('(max-width: 767px)')
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false)
  const mobileSidebarReturnFocusRef = useRef<HTMLElement | null>(null)
  const mobileSidebarWasOpenRef = useRef(false)
  // Latest sidebar width in pixels and a render-phase-independent mirror of the collapse state,
  // so the floating fallback can be positioned no matter which toggle instance holds the ref.
  const sidebarPixelWidthRef = useRef<number | null>(null)
  const sidebarStateRef = useRef(sidebarState)

  const rememberMobileSidebarReturnFocus = useCallback((): void => {
    const activeElement = document.activeElement
    mobileSidebarReturnFocusRef.current =
      activeElement instanceof HTMLElement && activeElement !== document.body ? activeElement : null
  }, [])
  const openMobileSidebar = useCallback((): void => {
    rememberMobileSidebarReturnFocus()
    setIsMobileSidebarOpen(true)
  }, [rememberMobileSidebarReturnFocus])
  const closeMobileSidebar = useCallback((): HTMLElement | null => {
    setIsMobileSidebarOpen(false)
    return mobileSidebarReturnFocusRef.current
  }, [])
  const toggleMobileSidebar = useCallback((): void => {
    if (!isMobileSidebarOpen) rememberMobileSidebarReturnFocus()
    setIsMobileSidebarOpen(!isMobileSidebarOpen)
  }, [isMobileSidebarOpen, rememberMobileSidebarReturnFocus])
  const seenSidebarRequest = useRef<number | undefined>(undefined)
  const openSidebarForNavigation = useEffectEvent(() => {
    if (isMobile) {
      if (!isMobileSidebarOpen) openMobileSidebar()
    } else setSidebarState('open')
  })
  useLayoutEffect(() => {
    if (sidebarOpenRequest === undefined || sidebarOpenRequest === seenSidebarRequest.current)
      return
    seenSidebarRequest.current = sidebarOpenRequest
    openSidebarForNavigation()
  }, [sidebarOpenRequest])
  const toggleSidebar = useCallback(
    (): void => setSidebarState((state) => (state === 'collapsed' ? 'open' : 'collapsed')),
    []
  )
  const syncSidebarTogglePosition = useCallback((panelWidth: number): void => {
    sidebarPixelWidthRef.current = panelWidth
    // While expanded the toggle sits inline in the sidebar header; only the collapsed floating
    // fallback needs explicit positioning.
    if (sidebarStateRef.current !== 'collapsed') return
    const toggle = sidebarToggleRef.current
    if (toggle) toggle.style.left = `${Math.max(0, panelWidth - SIDEBAR_TOGGLE_RIGHT_INSET)}px`
  }, [])

  const groupRef = useRef<GroupImperativeHandle | null>(null)
  const sidebarSpaceInPreview = useRef(false)
  const resizeSidebar = useCallback(
    (panel: PanelImperativeHandle, percentage: number, direction: PanelAnimationDirection) => {
      const group = groupRef.current
      const layout = group?.getLayout()
      const conversationSize = layout?.['main-content']
      if (group && layout && conversationSize !== undefined) {
        const conversationClosed = conversationSize === 0
        if (direction === 'closing') sidebarSpaceInPreview.current = conversationClosed
        const nextPreviewSize = Number((100 - conversationSize - percentage).toFixed(3))
        // Let the preview give back the sidebar's space even if the conversation has reopened.
        if (
          conversationClosed ||
          (sidebarSpaceInPreview.current &&
            layout['right-panel-resizable'] > 0 &&
            nextPreviewSize >= PREVIEW_PANEL_MIN_OPEN_SIZE)
        ) {
          group.setLayout({
            ...layout,
            'left-panel': percentage,
            'right-panel-resizable': nextPreviewSize
          })
          return
        }
      }
      panel.resize(`${percentage}%`)
    },
    []
  )
  const sidebar = useAnimatedResizablePanel({
    enabled: !isMobile,
    applySize: resizeSidebar,
    panelState: sidebarState,
    requestVersion: sidebarOpenRequest,
    defaultOpenSize: SIDEBAR_PANEL_DEFAULT_SIZE,
    minOpenSize: SIDEBAR_PANEL_MIN_OPEN_SIZE,
    onPanelStateChange: setSidebarState,
    onPixelWidthChange: syncSidebarTogglePosition,
    collapseFocusTargetRef: sidebarToggleRef
  })

  const [initialPreviewDefaultSize] = useState(() =>
    previewPort.state === 'collapsed' ? PANEL_COLLAPSED_SIZE_CSS : PREVIEW_PANEL_DEFAULT_SIZE_CSS
  )
  const preview = useAnimatedResizablePanel({
    isPreview: true,
    enabled: !isMobile,
    panelState: previewPort.state,
    defaultOpenSize: PREVIEW_PANEL_DEFAULT_SIZE,
    minOpenSize: PREVIEW_PANEL_MIN_OPEN_SIZE,
    requestVersion: previewPort.openRequestVersion,
    onPanelStateChange: previewPort.syncState,
    collapseFocusTargetRef: previewToggleRef
  })

  const pendingGuide = usePackageOperationStore((state) => state.pendingGuide)
  const firstGuide = useRef<
    | {
        projectId: string
        sessionId: string
        previousPreview: WorkspaceTabs['preview']['active']
      }
    | undefined
  >(undefined)
  const syncImportLayout = useEffectEvent(() => {
    if (pendingGuide) {
      if (
        !isMobile &&
        pendingGuide.projectId === projectId &&
        tabs.conversation.active === sessionTab(pendingGuide.sessionId) &&
        claimFirstImport(pendingGuide.hasPriorImports)
      ) {
        firstGuide.current = {
          projectId,
          sessionId: pendingGuide.sessionId,
          previousPreview: tabs.preview.active
        }
        sidebar.animatePanelSize(PANEL_COLLAPSED_SIZE, 'closing')
      }
      return
    }

    // Clearing pendingGuide only means the attachment query finished. A dirty preview
    // can still be waiting for the user to approve leaving it.
    const request = firstGuide.current
    if (!request) return
    if (
      isMobile ||
      projectId !== request.projectId ||
      tabs.conversation.active !== sessionTab(request.sessionId)
    ) {
      firstGuide.current = undefined
      return
    }
    if (tabs.preview.active === request.previousPreview) return
    const id = packageGuideId(projectId, request.sessionId)
    if (tabs.preview.active !== previewTab(id)) {
      firstGuide.current = undefined
      return
    }
    if (previewPort.state !== 'open') return
    firstGuide.current = undefined
    // Only automatic import activation carries the guide initialization callback.
    // After a cancelled leave, a manual open of the same guide must keep the user's split.
    const item = usePreviewWorkbenchStore.getState().items.find((entry) => entry.id === id)
    if (item?.type !== 'tool' || !item.onPackageGuideReady) return
    const group = preview.separatorRef.current?.parentElement
    const available = group && availablePanelWidth(group)
    if (available)
      preview.animatePanelSize(PREVIEW_PANEL_MIN_OPEN_SIZE + 100 / available, 'opening')
  })
  useLayoutEffect(() => {
    syncImportLayout()
  }, [
    pendingGuide,
    projectId,
    tabs.conversation.active,
    tabs.preview.active,
    previewPort.state,
    isMobile
  ])

  useLayoutEffect(() => {
    if (isMobile || !preview.animationTarget) return
    const group = preview.separatorRef.current?.parentElement
    const panel = group?.querySelector<HTMLElement>(':scope > #right-panel-resizable')
    if (!group || !panel) return
    const available = availablePanelWidth(group)
    const width = (available * preview.animationTarget) / 100
    if (!width) return
    panel.style.setProperty('--notebook-opening-extra-width', `calc(${width}px - 100cqw)`)
    return () => {
      panel.style.removeProperty('--notebook-opening-extra-width')
    }
  }, [isMobile, preview.animationTarget, preview.separatorRef])

  useEffect(() => {
    sidebarStateRef.current = sidebarState
  }, [sidebarState])

  useEffect(() => {
    const dialog = mobileSidebarDialogRef.current
    if (isMobile && isMobileSidebarOpen) {
      mobileSidebarWasOpenRef.current = true
      dialog
        ?.querySelector<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
        ?.focus()
      return
    }

    if (!mobileSidebarWasOpenRef.current) return
    mobileSidebarWasOpenRef.current = false

    const activeElement = document.activeElement
    if (
      activeElement instanceof HTMLElement &&
      activeElement !== document.body &&
      document.contains(activeElement) &&
      !dialog?.contains(activeElement)
    ) {
      return
    }

    const returnFocus = mobileSidebarReturnFocusRef.current
    mobileSidebarReturnFocusRef.current = null
    if (returnFocus?.isConnected && !returnFocus.closest('[inert]')) returnFocus.focus()
  }, [isMobile, isMobileSidebarOpen, mobileSidebarDialogRef])

  const attachFloatingToggle = useCallback((button: HTMLButtonElement | null): void => {
    sidebarToggleRef.current = button
    const width = sidebarPixelWidthRef.current
    if (button && width !== null)
      button.style.left = `${Math.max(0, width - SIDEBAR_TOGGLE_RIGHT_INSET)}px`
  }, [])

  // Each toggle handoff (header instance ↔ floating fallback) unmounts the previously focused
  // button, dropping focus to <body>. Restore it on the surviving instance unless focus
  // legitimately lives elsewhere (e.g. the composer when the shortcut collapses the panel).
  const previousSidebarStateRef = useRef(sidebarState)
  useEffect(() => {
    const previousSidebarState = previousSidebarStateRef.current
    previousSidebarStateRef.current = sidebarState
    if (previousSidebarState === sidebarState) return

    const activeElement = document.activeElement
    if (
      activeElement instanceof HTMLElement &&
      activeElement !== document.body &&
      document.contains(activeElement)
    ) {
      return
    }
    sidebarToggleRef.current?.focus()
  }, [sidebarState])

  useEffect(() => {
    if (!isMobile || !isMobileSidebarOpen) return

    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') closeMobileSidebar()
    }
    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [closeMobileSidebar, isMobile, isMobileSidebarOpen])

  useEffect(() => {
    const toggleSidebarFromShortcut = (event: KeyboardEvent): void => {
      const isMac = window.api?.platform === 'darwin'
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        event.key.toLowerCase() !== 'b' ||
        !(isMac ? event.metaKey : event.ctrlKey) ||
        event.altKey ||
        event.shiftKey
      ) {
        return
      }

      const hasBlockingDialog = Array.from(
        document.querySelectorAll<HTMLElement>(OPEN_DIALOG_SELECTOR)
      ).some((dialog) => dialog !== mobileSidebarDialogRef.current)
      if (hasBlockingDialog) return

      event.preventDefault()
      if (isMobile) toggleMobileSidebar()
      else toggleSidebar()
    }

    window.addEventListener('keydown', toggleSidebarFromShortcut)
    return () => window.removeEventListener('keydown', toggleSidebarFromShortcut)
  }, [isMobile, mobileSidebarDialogRef, toggleMobileSidebar, toggleSidebar])

  return {
    groupRef,
    isMobile,
    mobileSidebar: {
      isOpen: isMobileSidebarOpen,
      open: openMobileSidebar,
      close: closeMobileSidebar
    },
    sidebar: {
      ...sidebar,
      state: sidebarState,
      defaultSize: SIDEBAR_PANEL_DEFAULT_SIZE_CSS,
      toggle: toggleSidebar,
      toggleRef: sidebarToggleRef,
      renderToggle: (inStrip) => (
        <button
          ref={inStrip ? sidebarToggleRef : attachFloatingToggle}
          type="button"
          data-testid="workspace-sidebar-toggle"
          className={`flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg bg-transparent text-action-panel-toggle shadow-none hover:bg-surface-control-hover ${inStrip ? 'mr-1' : 'absolute top-0 z-40'}`}
          style={
            inStrip
              ? undefined
              : {
                  left: `calc(${SIDEBAR_PANEL_DEFAULT_SIZE_CSS} - ${SIDEBAR_TOGGLE_RIGHT_INSET}px)`
                }
          }
          aria-label={
            sidebarState === 'collapsed' ? t('Expand sidebar panel') : t('Collapse sidebar panel')
          }
          aria-expanded={sidebarState !== 'collapsed'}
          aria-controls="left-panel"
          aria-keyshortcuts={window.api?.platform === 'darwin' ? 'Meta+B' : 'Control+B'}
          title={
            sidebarState === 'collapsed' ? t('Expand sidebar panel') : t('Collapse sidebar panel')
          }
          onClick={toggleSidebar}
        >
          <PanelLeft className="size-4" strokeWidth={2} fill="none" aria-hidden="true" />
        </button>
      )
    },
    preview: {
      ...preview,
      state: previewPort.state,
      defaultSize: initialPreviewDefaultSize,
      toggle: previewPort.toggle,
      collapse: () => previewPort.syncState('collapsed'),
      toggleButton: (
        <button
          ref={previewToggleRef}
          type="button"
          data-testid="workspace-preview-toggle"
          className={`absolute right-2 top-0 z-40 flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg ${
            previewPort.state === 'collapsed'
              ? 'bg-transparent shadow-none text-action-panel-toggle hover:bg-surface-control-hover'
              : 'bg-primary/20 shadow-card backdrop-blur text-action-panel-toggle'
          }`}
          aria-label={
            previewPort.state === 'collapsed'
              ? t('Expand preview panel')
              : t('Collapse preview panel')
          }
          aria-expanded={previewPort.state !== 'collapsed'}
          aria-controls="right-panel"
          title={
            previewPort.state === 'collapsed'
              ? t('Expand preview panel')
              : t('Collapse preview panel')
          }
          onClick={previewPort.toggle}
        >
          <PanelRight className="size-4" strokeWidth={2} fill="none" aria-hidden="true" />
        </button>
      )
    }
  }
}

type WorkspacePanelLayoutProps = {
  projectName: string
  canImport: boolean
  projectId: string
  tabs: WorkspaceTabs
  primaryPane: WorkspacePane
  secondaryConversation?: React.ReactNode
  sidebarOpenRequest?: number
  hasPreviewItems: boolean
  hasDraftContent?: boolean
  isPreviewPresentationActive?: boolean
  restoredPlanResponder?: RestoredPlanResponder
  previewAnnotations?: PreviewInteractionPort
  onPdfContextError?: (message: string | null) => void
  resolvePreviewOwner?: ResolvePreviewOwner
  preview: PreviewPanelLayoutPort
  renderDesktopSidebar: (options: {
    sidebarToggle: {
      state: ResizablePanelState
      onToggle: () => void
    }
    sidebarToggleRef: React.RefObject<HTMLButtonElement | null>
  }) => React.ReactNode
  renderMobileSidebar: (options: {
    isOpen: boolean
    close: () => HTMLElement | null
  }) => React.ReactNode
  renderConversation: (options: {
    isPreviewPanelCollapsed: boolean
    togglePreviewPanel: () => void
    openMobileSidebar: () => void
  }) => React.ReactNode
}

function paneForTarget(target: EventTarget | null): WorkspacePane | undefined {
  if (!(target instanceof Element)) return undefined
  const panel = target.closest('#main-content, #right-panel-resizable')
  if (!panel) return undefined
  return panel.id === 'main-content' ? 'conversation' : 'preview'
}

// Adapts the controller to the desktop split view and mobile drawer/sheet without owning page data.
const WorkspacePanelLayout = ({
  projectName,
  canImport,
  projectId,
  tabs,
  primaryPane,
  secondaryConversation,
  sidebarOpenRequest,
  hasPreviewItems,
  hasDraftContent = false,
  isPreviewPresentationActive = true,
  restoredPlanResponder,
  previewAnnotations,
  onPdfContextError,
  resolvePreviewOwner,
  preview: previewPort,
  renderDesktopSidebar,
  renderMobileSidebar,
  renderConversation
}: WorkspacePanelLayoutProps): React.JSX.Element => {
  const { t } = useTranslation()
  const mobileSidebarDialogRef = useRef<HTMLDivElement | null>(null)
  const { groupRef, isMobile, mobileSidebar, sidebar, preview } = useWorkspacePanelLayout(
    previewPort,
    mobileSidebarDialogRef,
    projectId,
    tabs,
    sidebarOpenRequest
  )
  useBlockingOverlaySurface(mobileSidebarDialogRef, isMobile && mobileSidebar.isOpen)

  const [leftStrip, setLeftStrip] = useState<HTMLDivElement | null>(null)
  const [rightStrip, setRightStrip] = useState<HTMLDivElement | null>(null)
  const [leftBody, setLeftBody] = useState<HTMLDivElement | null>(null)
  const [rightBody, setRightBody] = useState<HTMLDivElement | null>(null)
  const slots = {
    conversation: { strip: leftStrip, body: leftBody },
    preview: { strip: rightStrip, body: rightBody }
  }
  const presentation = useTabPresentation(projectId, tabs, slots, resolvePreviewOwner)
  const collapsed = !isMobile && tabs.conversationCollapsed && preview.state === 'open'
  const bothCollapsed = collapsed && sidebar.state === 'collapsed'
  const previewDividerDisabled = collapsed || preview.state === 'collapsed'
  const sidebarToggleInStrip =
    !isMobile &&
    !collapsed &&
    sidebar.state === 'collapsed' &&
    hasWorkspaceStrip(tabs, 'conversation', presentation.dragged)
  const restoreRef = useRef<HTMLButtonElement | null>(null)
  const setConversationState = useCallback(
    (state: ResizablePanelState) => {
      if (state === 'collapsed' && preview.state === 'collapsed') return false
      const scope =
        state === 'collapsed'
          ? workbenchPreviewGuardScope(projectId, panePreviewId(projectId, 'conversation'))
          : undefined
      return previewLeaveGuards.request(scope, () => {
        useWorkspaceTabs
          .getState()
          .update(projectId, (layout) =>
            layout.conversationCollapsed === (state === 'collapsed')
              ? layout
              : { ...layout, conversationCollapsed: state === 'collapsed' }
          )
        return true
      })
    },
    [projectId, preview.state]
  )
  // Portal events bubble through the React owner, which can be in the other
  // pane. Track the actual DOM destination, including non-focusable message text.
  const lastPane = useRef<WorkspacePane | undefined>(undefined)
  useLayoutEffect(() => {
    lastPane.current = undefined
    if (isMobile) return
    const rememberPane = (event: Event): void => {
      const pane = paneForTarget(event.target)
      if (pane) lastPane.current = pane
    }
    document.addEventListener('pointerdown', rememberPane, true)
    document.addEventListener('focusin', rememberPane, true)
    return () => {
      document.removeEventListener('pointerdown', rememberPane, true)
      document.removeEventListener('focusin', rememberPane, true)
    }
  }, [isMobile, projectId])

  useWorkspaceCloseHandler(
    isMobile
      ? undefined
      : () => {
          const focusedFrame = document.activeElement?.matches('iframe, webview')
            ? paneForTarget(document.activeElement)
            : undefined
          const pane = collapsed
            ? 'preview'
            : preview.state === 'collapsed'
              ? 'conversation'
              : (focusedFrame ?? lastPane.current ?? 'preview')
          const key = tabs[pane].active
          if (!key) {
            if (pane === 'preview') preview.collapse()
            else setConversationState('collapsed')
            return true
          }
          if (
            preview.state === 'collapsed' &&
            key.startsWith('draft:') &&
            tabs.conversation.tabs.length === 1
          ) {
            // Keep unsent content accessible. Only a blank start surface may close the window.
            return hasDraftContent
          }
          presentation.close(key)
          // A declined dirty-file guard must consume the shortcut too.
          return true
        }
  )
  const conversation = useAnimatedResizablePanel({
    enabled: !isMobile,
    panelState: collapsed ? 'collapsed' : 'open',
    fillRemainingSpace: true,
    defaultOpenSize: 44,
    minOpenSize: 30,
    onPanelStateChange: setConversationState,
    collapseFocusTargetRef: restoreRef
  })
  const conversationNode = renderConversation({
    isPreviewPanelCollapsed: preview.state === 'collapsed',
    togglePreviewPanel: preview.toggle,
    openMobileSidebar: mobileSidebar.open
  })
  const focusSidebarAfterRestore = useRef(false)
  useLayoutEffect(() => {
    if (collapsed || !focusSidebarAfterRestore.current) return
    focusSidebarAfterRestore.current = false
    sidebar.toggleRef.current?.focus({ preventScroll: true })
  }, [collapsed, sidebar.toggleRef])
  const restoreConversation = collapsed && (
    <button
      type="button"
      ref={restoreRef}
      className={cn(
        'mr-1 grid size-7 shrink-0 place-items-center rounded-md text-text-300 hover:bg-bg-200',
        bothCollapsed && 'ml-[10px]'
      )}
      aria-label={t('Expand conversation panel')}
      aria-controls="main-content"
      aria-expanded={false}
      title={t('Expand conversation panel')}
      onClick={() => {
        focusSidebarAfterRestore.current = bothCollapsed
        setConversationState('open')
      }}
    >
      <PanelLeft className="size-4" />
    </button>
  )
  const isEmptyPane = (pane: WorkspacePane): boolean =>
    tabs[pane].tabs.length === 0 && tabs[otherPane(pane)].tabs.length > 0
  const tabSlots = (pane: WorkspacePane): React.JSX.Element => {
    const isPreview = pane === 'preview'
    const empty = isEmptyPane(pane)
    const leadingControl = isPreview
      ? restoreConversation
      : sidebarToggleInStrip && sidebar.renderToggle(true)
    const overlay =
      !(isPreview && collapsed) &&
      (empty || (tabs[pane].tabs.length === 1 && !tabs[pane].active?.startsWith('preview:')))
    return (
      <div
        id={isPreview ? 'right-panel' : undefined}
        className="relative flex h-full min-h-0 flex-col"
      >
        <div
          data-testid={isPreview ? 'preview-panel-top-bar' : undefined}
          className={`flex min-w-0 shrink-0 items-start pr-12 ${leadingControl ? 'pl-1' : 'pl-2'} ${overlay ? 'absolute inset-x-0 top-0 z-10 bg-bg-10' : ''}`}
        >
          {leadingControl}
          <div className="flex min-w-0 flex-1" ref={isPreview ? setRightStrip : setLeftStrip} />
        </div>
        <div className="min-h-0 flex-1" ref={isPreview ? setRightBody : setLeftBody}>
          {empty && (isPreview ? preview.state === 'open' : !collapsed) && (
            <WorkspacePaneEmpty pane={pane} />
          )}
        </div>
      </div>
    )
  }
  useNotebookOutputDragWidth(preview.separatorRef, !isMobile && !previewDividerDisabled)

  return (
    <TabPresentationContext.Provider value={isMobile ? null : presentation}>
      <WorkspacePackageDropZone
        projectId={projectId}
        projectName={projectName}
        canImport={canImport}
      >
        {mobileSidebar.isOpen ? (
          <button
            type="button"
            className="fixed inset-0 z-[65] bg-black/45 md:hidden"
            aria-label={t('Close navigation')}
            tabIndex={-1}
            onClick={mobileSidebar.close}
          />
        ) : null}
        {isMobile ? (
          <FocusScope
            asChild
            loop={mobileSidebar.isOpen}
            trapped={mobileSidebar.isOpen}
            onMountAutoFocus={(event) => event.preventDefault()}
            onUnmountAutoFocus={(event) => event.preventDefault()}
          >
            <div
              ref={mobileSidebarDialogRef}
              role={mobileSidebar.isOpen ? 'dialog' : undefined}
              aria-modal={mobileSidebar.isOpen ? true : undefined}
              aria-label={mobileSidebar.isOpen ? t('Workspace navigation') : undefined}
              className="contents"
            >
              {renderMobileSidebar({
                isOpen: mobileSidebar.isOpen,
                close: mobileSidebar.close
              })}
            </div>
          </FocusScope>
        ) : null}
        <ResizablePanelGroup
          groupRef={groupRef}
          orientation="horizontal"
          resizeTargetMinimumSize={{ coarse: 20, fine: 20 }}
          aria-hidden={isMobile && mobileSidebar.isOpen ? true : undefined}
          inert={isMobile && mobileSidebar.isOpen ? true : undefined}
          disabled={bothCollapsed}
          className={cn(
            'min-w-0 flex-1 has-[>[data-separator=active]]:cursor-grabbing! [&:has(>[data-separator=active])_[data-resize-cursor]]:cursor-grabbing!',
            !isMobile && '-mr-[10px]',
            // The layout library sorts panels by offset on re-registration. Keep the two
            // 1px separators in flow and offset them to preserve the full-width preview.
            bothCollapsed && '-ml-[12px] [&>[data-separator]]:invisible'
          )}
        >
          {!isMobile ? (
            <>
              <ResizablePanel
                id="left-panel"
                panelRef={sidebar.panelRef}
                defaultSize={sidebar.defaultSize}
                minSize={sidebar.minSize}
                collapsible
                collapsedSize="0%"
                onResize={(panelSize, _panelId, previousPanelSize) =>
                  sidebar.onResize(panelSize, previousPanelSize)
                }
              >
                {renderDesktopSidebar({
                  sidebarToggle: { state: sidebar.state, onToggle: sidebar.toggle },
                  sidebarToggleRef: sidebar.toggleRef
                })}
              </ResizablePanel>

              <VerticalResizeHandle
                elementRef={sidebar.separatorRef}
                aria-label={t('Resize left panel')}
                disabled={sidebar.state === 'collapsed'}
                showDivider={false}
              />
            </>
          ) : null}

          <ResizablePanel
            id="main-content"
            panelRef={conversation.panelRef}
            defaultSize={isMobile ? '100%' : undefined}
            minSize={isMobile ? '30%' : conversation.minSize}
            collapsible={!isMobile && preview.state === 'open'}
            collapsedSize="0%"
            onResize={(size, _id, previous) => {
              if (!isMobile) conversation.onResize(size, previous)
            }}
          >
            {isMobile ? (
              <div className="h-full" ref={setLeftBody} />
            ) : (
              <div className="relative h-full">
                {tabSlots('conversation')}
                {preview.state === 'open' && (
                  <button
                    type="button"
                    className="absolute top-0 right-1 z-10 grid size-7 place-items-center rounded-md text-text-300 hover:bg-bg-200"
                    onClick={() => setConversationState('collapsed')}
                    aria-label={t('Collapse conversation panel')}
                    title={t('Collapse conversation panel')}
                  >
                    <PanelLeft className="size-4" />
                  </button>
                )}
              </div>
            )}
          </ResizablePanel>
          {!isMobile ? (
            <>
              <VerticalResizeHandle
                elementRef={preview.separatorRef}
                aria-label={t('Resize right panel')}
                disabled={previewDividerDisabled}
              />
            </>
          ) : null}
          <PreviewPanel
            isMobile={isMobile}
            panelRef={preview.panelRef}
            defaultSize={preview.defaultSize}
            minSize={preview.minSize}
            onResize={preview.onResize}
            restoredPlanResponder={restoredPlanResponder}
            {...previewAnnotations}
            onPdfContextError={onPdfContextError}
          >
            {!isMobile && tabSlots('preview')}
            {/* Desktop tabs and bodies are portaled into the pane slots above. */}
            <div className={isMobile ? 'h-full' : 'hidden'}>
              <MobilePreviewSheet
                isMobile={isMobile}
                open={isPreviewPresentationActive && preview.state === 'open'}
                onClose={preview.collapse}
                restoredPlanResponder={restoredPlanResponder}
                {...previewAnnotations}
                onPdfContextError={onPdfContextError}
              />
            </div>
          </PreviewPanel>
        </ResizablePanelGroup>
        <PaneContentHost
          target={slots[primaryPane].body}
          active={
            isMobile ||
            (!isEmptyPane(primaryPane) && !tabs[primaryPane].active?.startsWith('preview:'))
          }
        >
          {conversationNode}
        </PaneContentHost>
        {!isMobile && secondaryConversation && (
          <PaneContentHost target={rightBody} active={!tabs.preview.active?.startsWith('preview:')}>
            {secondaryConversation}
          </PaneContentHost>
        )}
        {!isMobile && !collapsed && (hasPreviewItems || tabs.previewEmptiedByMove)
          ? preview.toggleButton
          : null}
        {!isMobile && !collapsed && sidebar.state === 'collapsed' && !sidebarToggleInStrip
          ? sidebar.renderToggle(false)
          : null}
      </WorkspacePackageDropZone>
    </TabPresentationContext.Provider>
  )
}

export { WorkspacePanelLayout }

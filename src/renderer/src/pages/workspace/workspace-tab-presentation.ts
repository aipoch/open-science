import { createContext, useEffect, useLayoutEffect, useState, type DragEvent } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useSessionStore } from '@/stores/session-store'
import { useNavigationStore } from '@/stores/navigation-store'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import type { PreviewItem } from '@/stores/preview-workbench-contract'
import type { PreviewInteractionPort } from './previews/preview-types'
import type { LibraryReferenceActions } from './previews/library-reference-actions'
import type { RestoredPlanResponder } from './session-plan/SessionPlanSurfaces'
import type { PreviewPdfOwner } from './use-pdf-context-action'
import { previewLeaveGuards, workbenchPreviewGuardScope } from '@/stores/preview-leave-guard'
import {
  draftTab,
  emptyWorkspaceTabs,
  openWorkspaceTab,
  otherPane,
  panes,
  previewTab,
  removeWorkspaceTab,
  sessionTab,
  tabId,
  tabPane,
  useWorkspaceTabs,
  type WorkspacePane,
  type WorkspaceTab,
  type WorkspaceTabs
} from '@/stores/workspace-tabs-store'

export function useProjectTabLayout(
  project: string,
  hydrated: boolean
): { layout: WorkspaceTabs; selected: string | undefined } {
  const layout = useWorkspaceTabs((s) => s.projects[project] ?? emptyWorkspaceTabs)
  const selected = useSessionStore((s) => s.selectedSessionId)
  const sessions = useSessionStore(
    useShallow((s) =>
      s.sessions
        .filter((x) => x.projectId === project && x.archivedAt === undefined)
        .map((x) => x.id)
    )
  )
  const previews = usePreviewWorkbenchStore((s) => s.items),
    previewProject = usePreviewWorkbenchStore((s) => s.activeProjectId)
  useLayoutEffect(() => {
    if (!project) return
    useWorkspaceTabs.getState().update(project, (current) => {
      let next = current
      for (const pane of panes)
        for (const key of current[pane].tabs) {
          if (hydrated && key.startsWith('session:') && !sessions.includes(tabId(key)))
            next = removeWorkspaceTab(next, key)
        }
      if (previewProject === project) {
        for (const item of previews) {
          const key = previewTab(item.id)
          if (!tabPane(next, key)) {
            const group = next.preview
            next = {
              ...next,
              previewEmptiedByMove: false,
              preview: {
                tabs: [...group.tabs, key],
                active:
                  item.id === usePreviewWorkbenchStore.getState().activeItemId &&
                  (!group.active || group.active.startsWith('preview:'))
                    ? key
                    : (group.active ?? key)
              }
            }
          }
        }
      }
      return next
    })
  }, [project, hydrated, sessions, previews, previewProject])
  useLayoutEffect(() => {
    if (!project) return
    const layout = useWorkspaceTabs.getState().projects[project] ?? emptyWorkspaceTabs
    const currentSession = useSessionStore
      .getState()
      .sessions.find((session) => session.id === selected)
    if (selected && (!currentSession || currentSession.projectId === project)) {
      openWorkspaceTab(project, sessionTab(selected))
    } else if (!panes.some((pane) => layout[pane].active?.startsWith('draft:'))) {
      openWorkspaceTab(project, draftTab(project))
    }
  }, [project, selected, hydrated])
  useEffect(
    () =>
      usePreviewWorkbenchStore.subscribe((state, prev) => {
        if (
          state.activeProjectId !== project ||
          prev.activeProjectId !== project ||
          state.items === prev.items
        )
          return
        for (const item of prev.items) {
          if (!state.items.some((next) => next.id === item.id))
            useWorkspaceTabs
              .getState()
              .update(project, (layout) => removeWorkspaceTab(layout, previewTab(item.id)))
        }
      }),
    [project]
  )
  return { layout, selected }
}

export const hasWorkspaceStrip = (
  layout: WorkspaceTabs,
  pane: WorkspacePane,
  dragged?: WorkspaceTab
): boolean => {
  const { tabs } = layout[pane]
  return (
    tabs.length > 1 ||
    !!tabs[0]?.startsWith('preview:') ||
    (!!dragged && tabPane(layout, dragged) === otherPane(pane))
  )
}

type PaneSlots = Record<
  WorkspacePane,
  { strip: HTMLDivElement | null; body: HTMLDivElement | null }
>
export type PreviewOwnerPorts = {
  interactions: PreviewInteractionPort & { onPdfContextError?: (message: string | null) => void }
  pdfOwner: PreviewPdfOwner
  restoredPlanResponder: RestoredPlanResponder
  libraryReferenceTarget: Pick<
    LibraryReferenceActions,
    'currentSessionId' | 'canAddToCurrent' | 'addToCurrent'
  >
}

export type ResolvePreviewOwner = (
  item: PreviewItem,
  pane: WorkspacePane,
  isCurrent: () => boolean
) => PreviewOwnerPorts | undefined

type TabPresentation = {
  project: string
  layout: WorkspaceTabs
  slots: PaneSlots
  resolvePreviewOwner?: ResolvePreviewOwner
  dragged?: WorkspaceTab
  start: (key: WorkspaceTab, event: DragEvent) => void
  end: () => void
  select: (key: WorkspaceTab, pane?: WorkspacePane) => void
  close: (key: WorkspaceTab) => boolean
}
export const TabPresentationContext = createContext<TabPresentation | null>(null)
export const workspaceTabDragType = 'application/x-open-science-workspace-tab'

const setRoundedTabDragImage = (event: DragEvent): void => {
  const { currentTarget, dataTransfer, clientX, clientY } = event
  const bounds = currentTarget.getBoundingClientRect()
  const image = currentTarget.cloneNode(true) as HTMLElement
  const width = Math.min(bounds.width, 180)
  image.inert = true
  image.removeAttribute('id')
  for (const element of image.querySelectorAll('[id]')) element.removeAttribute('id')
  image.classList.add('rounded-md', 'overflow-hidden', 'bg-bg-200')
  // Chromium snapshots the element, including its clip, before the next frame.
  Object.assign(image.style, {
    position: 'fixed',
    top: '-10000px',
    left: '0',
    width: `${width}px`,
    height: `${bounds.height}px`,
    clipPath: 'inset(0 round var(--radius-md))'
  })
  currentTarget.ownerDocument.body.append(image)
  dataTransfer.setDragImage(
    image,
    Math.max(0, Math.min(clientX - bounds.left, width)),
    Math.max(0, Math.min(clientY - bounds.top, bounds.height))
  )
  requestAnimationFrame(() => image.remove())
}

export function useTabPresentation(
  project: string,
  layout: WorkspaceTabs,
  slots: PaneSlots,
  resolvePreviewOwner?: ResolvePreviewOwner
): TabPresentation {
  const [dragged, setDragged] = useState<WorkspaceTab>()
  useEffect(() => {
    if (!dragged) return
    const clear = (): void => setDragged(undefined)
    const escape = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') clear()
    }
    window.addEventListener('dragend', clear)
    window.addEventListener('drop', clear)
    window.addEventListener('blur', clear)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('dragend', clear)
      window.removeEventListener('drop', clear)
      window.removeEventListener('blur', clear)
      window.removeEventListener('keydown', escape)
    }
  }, [dragged])
  const select = (key: WorkspaceTab, target?: WorkspacePane): void => {
    const before = useWorkspaceTabs.getState().projects[project] ?? emptyWorkspaceTabs
    const source = tabPane(before, key)
    const pane = target ?? source ?? 'conversation'
    const outgoing = before[pane].active
    const commit = (): void => {
      const store = usePreviewWorkbenchStore.getState()
      const reveal = (): void => {
        const next = useWorkspaceTabs.getState().projects[project]
        if (pane === 'preview') store.openPanel()
        else if (source === 'preview' && next?.previewEmptiedByMove) store.collapsePanel()
      }
      if (key.startsWith('session:')) {
        useNavigationStore.getState().openSession(project, tabId(key), 'user', reveal, pane)
      } else if (key.startsWith('draft:')) {
        openWorkspaceTab(project, key, pane)
        useSessionStore.getState().clearSelection()
        reveal()
      } else {
        store.activateItem(tabId(key), pane, reveal)
      }
    }
    if (key.startsWith('draft:') && outgoing?.startsWith('preview:') && outgoing !== key)
      previewLeaveGuards.request(workbenchPreviewGuardScope(project, tabId(outgoing)), commit)
    else commit()
  }
  return {
    project,
    layout,
    slots,
    resolvePreviewOwner,
    dragged,
    select,
    start: (key, e) => {
      e.dataTransfer.setData(workspaceTabDragType, key)
      e.dataTransfer.effectAllowed = 'move'
      setRoundedTabDragImage(e)
      setDragged(key)
    },
    end: () => setDragged(undefined),
    close: (key) => {
      if (key.startsWith('preview:') && !usePreviewWorkbenchStore.getState().removeItem(tabId(key)))
        return false
      const pane = tabPane(layout, key)
      useWorkspaceTabs.getState().update(project, (current) => removeWorkspaceTab(current, key))
      const next = useWorkspaceTabs.getState().projects[project]
      const preview = usePreviewWorkbenchStore.getState()
      if (pane === 'preview' && !next.preview.tabs.length && preview.panelState === 'open')
        preview.collapsePanel()
      if (pane && layout[pane].active === key) {
        const fallback = next[pane].active ?? next[otherPane(pane)].active
        if (
          key.startsWith('session:') &&
          useSessionStore.getState().selectedSessionId === tabId(key) &&
          fallback?.startsWith('preview:')
        ) {
          const peer = next[otherPane(pane)].active
          if (peer?.startsWith('session:')) useSessionStore.getState().selectSession(tabId(peer))
          else if (peer?.startsWith('draft:')) useSessionStore.getState().clearSelection()
        }
        if (fallback) select(fallback)
        else select(draftTab(project), 'conversation')
      }
      return true
    }
  }
}

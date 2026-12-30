import { create } from 'zustand'

export type WorkspacePane = 'conversation' | 'preview'
export type WorkspaceTab = `session:${string}` | `preview:${string}` | `draft:${string}`
export const sessionTab = (id: string): WorkspaceTab => `session:${id}`
export const previewTab = (id: string): WorkspaceTab => `preview:${id}`
export const draftTab = (id: string): WorkspaceTab => `draft:${id}`
export const tabId = (tab: WorkspaceTab): string => tab.slice(tab.indexOf(':') + 1)
export const otherPane = (pane: WorkspacePane): WorkspacePane =>
  pane === 'preview' ? 'conversation' : 'preview'
export const panes = ['conversation', 'preview'] as const
export type TabGroup = { tabs: WorkspaceTab[]; active?: WorkspaceTab }
export type WorkspaceTabs = Record<WorkspacePane, TabGroup> & {
  conversationCollapsed: boolean
  // A preview emptied by a move can be reopened as a drop target.
  previewEmptiedByMove?: boolean
}
export const emptyWorkspaceTabs: WorkspaceTabs = {
  conversation: { tabs: [] },
  preview: { tabs: [] },
  conversationCollapsed: false
}
export const tabPane = (layout: WorkspaceTabs, key: WorkspaceTab): WorkspacePane | undefined =>
  panes.find((pane) => layout[pane].tabs.includes(key))
export function removeWorkspaceTab(layout: WorkspaceTabs, key: WorkspaceTab): WorkspaceTabs {
  const pane = tabPane(layout, key)
  if (!pane) return layout
  const group = layout[pane],
    index = group.tabs.indexOf(key)
  const tabs = group.tabs.filter((tab) => tab !== key)
  return {
    ...layout,
    [pane]: {
      tabs,
      active: group.active === key ? tabs[Math.min(index, tabs.length - 1)] : group.active
    },
    conversationCollapsed: tabs.length
      ? layout.conversationCollapsed
      : pane === 'conversation' && layout.preview.tabs.length > 0
  }
}
export function replaceWorkspaceTab(
  project: string,
  previous: WorkspaceTab,
  replacement: WorkspaceTab
): void {
  if (previous === replacement) return
  useWorkspaceTabs.getState().update(project, (layout) => {
    const pane = tabPane(layout, previous)
    if (!pane) return layout
    const next = removeWorkspaceTab(layout, replacement)
    const group = next[pane]
    return {
      ...next,
      [pane]: {
        tabs: group.tabs.map((key) => (key === previous ? replacement : key)),
        active: group.active === previous ? replacement : group.active
      }
    }
  })
}

export function panePreviewId(
  project: string | undefined,
  pane: WorkspacePane,
  fallback?: string
): string | undefined {
  const layout = project ? useWorkspaceTabs.getState().projects[project] : undefined
  if (!layout || !layout[pane].tabs.length) {
    return fallback && layout?.[otherPane(pane)].tabs.includes(previewTab(fallback))
      ? undefined
      : fallback
  }
  const active = layout[pane].active
  return active?.startsWith('preview:') ? tabId(active) : undefined
}

export const pdfDraftScope = (project: string, draftKey?: string): string =>
  draftKey?.startsWith(`new:${project}:`) ? draftKey : project

export function placeWorkspaceTab(
  layout: WorkspaceTabs,
  key: WorkspaceTab,
  target?: WorkspacePane
): WorkspaceTabs {
  const source = tabPane(layout, key)
  const pane = target ?? source ?? (key.startsWith('preview:') ? 'preview' : 'conversation')
  if (
    source === pane &&
    layout[pane].active === key &&
    !(pane === 'conversation' && layout.conversationCollapsed)
  )
    return layout
  const next = source && source !== pane ? removeWorkspaceTab(layout, key) : layout
  const group = next[pane]
  return {
    ...next,
    [pane]: { tabs: source === pane ? group.tabs : [...group.tabs, key], active: key },
    previewEmptiedByMove:
      pane === 'conversation' &&
      (next.previewEmptiedByMove === true || (source === 'preview' && !next.preview.tabs.length)),
    conversationCollapsed:
      pane === 'conversation'
        ? false
        : next.conversationCollapsed ||
          (source === 'conversation' && !next.conversation.tabs.length)
  }
}

// Keep user placements. A file missing from local storage (e.g. after a restore on
// another device) belongs in the right pane unless it already lives on the left.
export function addMissingPreviewTabs(
  layout: WorkspaceTabs,
  previews: readonly { id: string }[],
  activeItemId?: string
): WorkspaceTabs {
  let next = layout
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
            item.id === activeItemId && (!group.active || group.active.startsWith('preview:'))
              ? key
              : (group.active ?? key)
        }
      }
    }
  }
  return next
}

// Only placement metadata is local. Session and preview owners still decide which content exists.
const storageKey = (project: string): string => `open-science:workspace-tabs:v1:${project}`
function readLayout(project: string): WorkspaceTabs {
  try {
    const value = JSON.parse(
      localStorage.getItem(storageKey(project)) ?? 'null'
    ) as WorkspaceTabs | null
    if (!value || typeof value.conversationCollapsed !== 'boolean') return emptyWorkspaceTabs
    const seen = new Set<string>()
    for (const pane of panes) {
      const group = value[pane]
      if (
        !Array.isArray(group?.tabs) ||
        (group.tabs.length ? !group.tabs.includes(group.active!) : group.active !== undefined)
      )
        return emptyWorkspaceTabs
      for (const key of group.tabs) {
        if (typeof key !== 'string' || !/^(session|preview|draft):.+/.test(key) || seen.has(key))
          return emptyWorkspaceTabs
        seen.add(key)
      }
    }
    return value
  } catch {
    return emptyWorkspaceTabs
  }
}
// Transient panel commands are consumed after React commits the target tab.
export type PanelRequest = {
  projectId: string
  tab: WorkspaceTab
  revision: number
  action: 'collapse-sidebar' | 'narrow-preview'
}
type Store = {
  panelRequest?: PanelRequest
  requestPanelAction: (request: PanelRequest) => void
  clearPanelRequest: (request: PanelRequest) => void
  previewResizeRevision: number
  recordPreviewResize: () => void
  projects: Record<string, WorkspaceTabs>
  update: (project: string, edit: (layout: WorkspaceTabs) => WorkspaceTabs) => void
}
export const useWorkspaceTabs = create<Store>((set) => ({
  projects: {},
  requestPanelAction: (panelRequest) => set({ panelRequest }),
  clearPanelRequest: (request) =>
    set((state) => (state.panelRequest === request ? { panelRequest: undefined } : state)),
  previewResizeRevision: 0,
  recordPreviewResize: () =>
    set((state) => ({ previewResizeRevision: state.previewResizeRevision + 1 })),
  update: (project, edit) =>
    set((state) => {
      const current = state.projects[project] ?? readLayout(project),
        next = edit(current)
      if (state.projects[project] === next) return state
      try {
        localStorage.setItem(storageKey(project), JSON.stringify(next))
      } catch {
        /* Workspaces without browser storage retain placement until reload. */
      }
      return { projects: { ...state.projects, [project]: next } }
    })
}))
export function openWorkspaceTab(
  project: string,
  key: WorkspaceTab,
  targetPane?: WorkspacePane
): void {
  useWorkspaceTabs
    .getState()
    .update(project, (layout) => placeWorkspaceTab(layout, key, targetPane))
}

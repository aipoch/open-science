import { useEffect, useLayoutEffect, useRef } from 'react'

import { useNavigationStore, type NavigationView } from '@/stores/navigation-store'
import { usePreviewWorkbenchStore } from '@/stores/preview-workbench-store'
import type { PreviewPanelState } from '@/stores/preview-workbench-contract'

export type CloseActivePaneAction = 'close-active-tab' | 'collapse-pane' | 'close-window'
export type AppShellCloseRequest = 'handled' | 'close-preview' | 'close-base'

// The desktop workspace owns portaled tab surfaces and their close guards. Let
// the shell route a base close there only while that layout is mounted.
let closeWorkspaceTab: (() => boolean) | undefined

export function useWorkspaceCloseHandler(handler: (() => boolean) | undefined): void {
  useLayoutEffect(() => {
    if (!handler) return
    closeWorkspaceTab = handler
    return () => {
      if (closeWorkspaceTab === handler) closeWorkspaceTab = undefined
    }
  }, [handler])
}

// Fallback for the single-pane mobile layout and windows outside the workspace.
export const decideCloseActivePaneAction = (input: {
  view: NavigationView
  panelState: PreviewPanelState
  hasActiveTab: boolean
}): CloseActivePaneAction => {
  if (input.view === 'workspace' && input.panelState === 'open') {
    return input.hasActiveTab ? 'close-active-tab' : 'collapse-pane'
  }

  return 'close-window'
}

// Executes the App Shell owner's presentation-tier decision, then applies the preview-internal
// tab-vs-pane-vs-window ladder only for the requested tier. Store state is read imperatively so the
// subscription is installed once yet always sees the current view and panel state.
export const useCloseActivePaneShortcut = (
  resolveCloseRequest?: () => AppShellCloseRequest
): void => {
  const resolveCloseRequestRef = useRef(resolveCloseRequest)
  useEffect(() => {
    resolveCloseRequestRef.current = resolveCloseRequest
  }, [resolveCloseRequest])

  useEffect(
    () =>
      window.api.window.onCloseActivePane?.(() => {
        const request = resolveCloseRequestRef.current?.() ?? 'close-base'
        if (request === 'handled') return

        const preview = usePreviewWorkbenchStore.getState()
        const view = useNavigationStore.getState().view
        const activeItem = preview.items.find((item) => item.id === preview.activeItemId)
        if (request === 'close-preview' && view === 'workspace') {
          if (preview.fileDialogItem) {
            preview.closeFileDialog()
            return
          }
          if (preview.panelState === 'open' && preview.expandedToolItemId === activeItem?.id) {
            preview.setToolItemExpanded(null)
            return
          }
        }
        if (request === 'close-preview') return
        if (view === 'workspace' && closeWorkspaceTab?.()) return

        const action = decideCloseActivePaneAction({
          view,
          panelState: preview.panelState,
          hasActiveTab: activeItem !== undefined
        })

        if (action === 'close-active-tab' && activeItem) {
          // Closing the last remaining tab collapses the panel in the same keypress so the shortcut
          // never leaves the third column open on its empty state. `items` is the pre-removal
          // snapshot, so length 1 means this was the final tab.
          preview.removeItem(activeItem.id)
          return
        }

        if (action === 'collapse-pane') {
          preview.collapsePanel()
          return
        }

        void window.api.window.close()
      }),
    []
  )
}

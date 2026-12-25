import { createContext, type ReactNode } from 'react'
import type { PreviewActionBindings } from '../preview-actions/preview-action-model'

// The file owner keeps version, download, annotation and leave transactions.
// Only the current document decides when these actions can be invoked.
export type BrowserFileControls = {
  attach: (state: 'file' | 'web' | undefined) => void
  close: () => void
  bindings: PreviewActionBindings
  identityKey: string
  versions?: ReactNode
  actions: (source: boolean) => ReactNode
}
export const BrowserFileContext = createContext<BrowserFileControls | undefined>(undefined)

// An Electron guest must remain connected to its original DOM parent even
// when the owning tab is dragged between the workbench's two pane slots.
export const BrowserPaneContext = createContext(false)

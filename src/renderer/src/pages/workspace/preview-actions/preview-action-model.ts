import {
  BookOpen,
  BookOpenText,
  ClipboardCopy,
  Download,
  Eye,
  ExternalLink,
  FolderOpen,
  Link,
  GitBranch,
  Maximize2,
  Maximize,
  ZoomOut,
  ZoomIn,
  RotateCcw,
  Search,
  Settings2,
  Database,
  SquareArrowOutUpRight,
  PackagePlus,
  X
} from 'lucide-react'

import type {
  ActionMenuBinding,
  ActionMenuDefinition,
  ActionMenuRecipeEntry
} from '@/components/action-menu'

export type PreviewCapabilityId =
  | 'add-to-chat'
  | 'follow-link'
  | 'new-link-tab'
  | 'find'
  | 'zoom-in'
  | 'zoom-out'
  | 'reset-zoom'
  | 'fullscreen'
  | 'browser-settings'
  | 'clear-site'
  | 'open-source'
  | 'copy-source-url'
  | 'pdf-context'
  | 'pdf-add-to-literature'
  | 'copy-path'
  | 'open-in-browser'
  | 'reveal-in-folder'
  | 'save-as-artifact'
  | 'provenance'
  | 'view-in-context'
  | 'download'
  | 'open-fullscreen'
  | 'close'

export type PreviewActionBinding = ActionMenuBinding<string | undefined>

export type PreviewActionBindings = Partial<Record<PreviewCapabilityId, PreviewActionBinding>>

export type PreviewMenuRecipeEntry = ActionMenuRecipeEntry<PreviewCapabilityId>

export const PREVIEW_CAPABILITY_CATALOG: Record<PreviewCapabilityId, ActionMenuDefinition> = {
  'add-to-chat': { labelKey: 'Add to chat', icon: PackagePlus },
  'follow-link': { labelKey: 'Open link', icon: Link },
  'new-link-tab': { labelKey: 'Open in new tab', icon: SquareArrowOutUpRight },
  find: { labelKey: 'Find', icon: Search },
  'zoom-out': { labelKey: 'Zoom out', icon: ZoomOut },
  'reset-zoom': { labelKey: 'Reset zoom', icon: RotateCcw },
  'zoom-in': { labelKey: 'Zoom in', icon: ZoomIn },
  fullscreen: { labelKey: 'Full screen', icon: Maximize },
  'browser-settings': { labelKey: 'Built-in browser', icon: Settings2 },
  'clear-site': { labelKey: 'Clear site data', icon: Database },
  'open-source': { labelKey: 'Open source in browser', icon: ExternalLink },
  'copy-source-url': { labelKey: 'Copy link', icon: Link },
  'pdf-context': { labelKey: 'Read with agent', icon: BookOpen },
  'pdf-add-to-literature': { labelKey: 'Add to Literature', icon: BookOpenText },
  'copy-path': { labelKey: 'Copy path', icon: ClipboardCopy },
  'open-in-browser': { labelKey: 'Open in browser', icon: ExternalLink },
  'reveal-in-folder': { labelKey: 'Reveal in folder', icon: FolderOpen },
  'save-as-artifact': { labelKey: 'Save as artifact', icon: PackagePlus },
  provenance: { labelKey: 'Provenance', icon: GitBranch },
  'view-in-context': { labelKey: 'View in context', icon: Eye },
  download: { labelKey: 'Download', icon: Download },
  'open-fullscreen': { labelKey: 'Open full screen preview', icon: Maximize2 },
  close: { labelKey: 'Close', icon: X }
}

export const PACKAGE_ATTACHMENT_PREVIEW_MENU_RECIPE: readonly PreviewMenuRecipeEntry[] = [
  { kind: 'action', action: 'add-to-chat' },
  { kind: 'action', action: 'close' }
]

export const LOCAL_PREVIEW_MENU_RECIPE: readonly PreviewMenuRecipeEntry[] = [
  { kind: 'action', action: 'copy-path' },
  { kind: 'action', action: 'open-in-browser' },
  { kind: 'action', action: 'reveal-in-folder' },
  { kind: 'action', action: 'save-as-artifact' },
  { kind: 'separator' },
  { kind: 'action', action: 'provenance' },
  { kind: 'action', action: 'view-in-context' },
  { kind: 'action', action: 'open-fullscreen' },
  { kind: 'action', action: 'download' },
  { kind: 'action', action: 'close' }
]

export const MANAGED_PREVIEW_MENU_RECIPE: readonly PreviewMenuRecipeEntry[] = [
  { kind: 'action', action: 'provenance' },
  { kind: 'action', action: 'view-in-context' },
  { kind: 'action', action: 'open-fullscreen' },
  { kind: 'action', action: 'open-in-browser' },
  { kind: 'action', action: 'download' },
  { kind: 'action', action: 'close' }
]

export const MANAGED_PDF_PREVIEW_MENU_RECIPE: readonly PreviewMenuRecipeEntry[] = [
  { kind: 'action', action: 'pdf-context' },
  { kind: 'action', action: 'pdf-add-to-literature' },
  { kind: 'separator' },
  ...MANAGED_PREVIEW_MENU_RECIPE
]

export const BROWSER_MENU_RECIPE: readonly PreviewMenuRecipeEntry[] = [
  { kind: 'action', action: 'follow-link' },
  { kind: 'action', action: 'new-link-tab' },
  { kind: 'action', action: 'copy-source-url' },
  { kind: 'action', action: 'open-source' },
  { kind: 'separator' },
  { kind: 'action', action: 'copy-path' },
  { kind: 'action', action: 'open-in-browser' },
  { kind: 'action', action: 'reveal-in-folder' },
  { kind: 'action', action: 'save-as-artifact' },
  { kind: 'action', action: 'add-to-chat' },
  { kind: 'action', action: 'provenance' },
  { kind: 'action', action: 'view-in-context' },
  { kind: 'action', action: 'download' },
  { kind: 'separator' },
  { kind: 'action', action: 'find' },
  { kind: 'row', actions: ['zoom-out', 'reset-zoom', 'zoom-in'] },
  { kind: 'action', action: 'fullscreen' },
  { kind: 'separator' },
  { kind: 'action', action: 'browser-settings' },
  { kind: 'action', action: 'clear-site' },
  { kind: 'action', action: 'close' }
]

const NATIVE_CONTEXT_MENU_SELECTOR =
  'input, textarea, select, button, iframe, webview, [contenteditable]:not([contenteditable="false"]), [data-preview-context-menu-passthrough]'

export const shouldHandlePreviewContextMenu = (target: EventTarget | null): boolean =>
  !(target instanceof Element && target.closest(NATIVE_CONTEXT_MENU_SELECTOR))

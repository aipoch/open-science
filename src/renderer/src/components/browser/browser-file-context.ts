import { createContext, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type {
  PreviewActionBindings,
  PreviewCapabilityId
} from '@/pages/workspace/preview-actions/preview-action-model'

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

// The file owner recreates handlers as its draft and save transactions change.
// Keep menu presentation reactive while invoking only the latest committed handler.
type FileCommands = Pick<BrowserFileControls, 'bindings' | 'close' | 'identityKey'> & {
  select: (versionId: string) => void
}
export function useBrowserFileCommands(commands: FileCommands): FileCommands {
  const latest = useRef(commands)
  useLayoutEffect(() => {
    latest.current = commands
  })
  const { identityKey, bindings } = commands
  const actions = useShallow((items: PreviewActionBindings) =>
    (Object.keys(items) as PreviewCapabilityId[]).filter((id) => items[id])
  )(bindings)
  const presentation = useShallow((items: PreviewActionBindings) =>
    actions.flatMap((id) =>
      Object.entries(items[id]!)
        .filter(([key]) => key !== 'execute')
        .flatMap(([key, value]) => [id, key, value])
    )
  )(bindings)
  return useMemo(() => {
    const metadata: Partial<Record<PreviewCapabilityId, Record<string, unknown>>> = {}
    for (let i = 0; i < presentation.length; i += 3) {
      const id = presentation[i] as PreviewCapabilityId
      const options: Record<string, unknown> = (metadata[id] ??= {})
      options[presentation[i + 1] as string] = presentation[i + 2]
    }
    const stable: PreviewActionBindings = {}
    for (const id of actions) {
      stable[id] = {
        ...metadata[id],
        execute: (value) => {
          if (latest.current.identityKey === identityKey)
            return latest.current.bindings[id]?.execute(value)
        }
      }
    }
    return {
      identityKey,
      bindings: stable,
      close: () => {
        if (latest.current.identityKey === identityKey) latest.current.close()
      },
      select: (id) => {
        if (latest.current.identityKey === identityKey) latest.current.select(id)
      }
    }
  }, [actions, presentation, identityKey])
}

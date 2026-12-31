import { createRef, useRef, useEffect, useState, useEffectEvent, type RefObject } from 'react'
import type { WebviewTag } from 'electron'
import type { HostedControls } from './HostedBrowser'
import { subscribeMaintenance } from '@/lib/browser/browser-maintenance'
import type { BrowserGuestEvent, SourcePreviewLoadState } from '../../../../shared/source-preview'
import { browserAddress } from '../../../../shared/browser-navigation'

export type Engine = 'file' | 'web'
export type History = Extract<BrowserGuestEvent, { type: 'history' }>
export type Context = {
  paused?: boolean
  url: string
  history?: History
  load?: SourcePreviewLoadState
  attempt: number
}
function webContext(url: string, attempt: number): WebContext {
  return { url, attempt, native: createRef<WebviewTag>(), host: createRef<HostedControls>() }
}
type WebContext = Context & {
  native: RefObject<WebviewTag | null>
  host: RefObject<HostedControls | null>
}

export function useBrowserBranches(
  applicationId: string | undefined,
  initial: string,
  startFile: string,
  direct: string
): {
  active: Engine
  contexts: { file: Context; web?: WebContext }
  parked?: { web: WebContext; boundary?: number }
  pending: boolean
  boundary?: number
  fileRef: RefObject<WebviewTag | null>
  update: (engine: Engine, patch: Partial<Context>) => void
  setActive: (engine: Engine) => void
  startWeb: (url: string) => void
  discardForward: () => void
  restoreBranch: () => void
  resume: () => void
  handleLoad: (engine: Engine, load: SourcePreviewLoadState) => void
} {
  const fileRef = useRef<WebviewTag | null>(null)
  const [pending, setPending] = useState(false)
  const [boundary, setBoundary] = useState<number>()

  const [active, setActive] = useState<Engine>(applicationId ? 'file' : 'web')
  const [contexts, setContexts] = useState<{ file: Context; web?: WebContext }>(() => ({
    file: { url: startFile, attempt: 0 },
    web: applicationId ? undefined : webContext(direct, 0)
  }))
  // Preserve the live forward branch until the provisional document commits.
  const [parked, setParked] = useState<{ web: WebContext; boundary?: number }>()

  const current = contexts[active] ?? contexts.file
  const entry = current.history?.entries[current.history.index]
  const update = (engine: Engine, patch: Partial<Context>): void => {
    setContexts((old) => (old[engine] ? { ...old, [engine]: { ...old[engine], ...patch } } : old))
  }
  const restoreBranch = (): void => {
    setPending(false)
    setBoundary(parked?.boundary)
    setContexts((old) => ({ ...old, web: parked?.web }))
    setParked(undefined)
  }
  const stopForMaintenance = useEffectEvent((target: string): void => {
    const matches = (context?: WebContext): boolean => {
      if (!context) return false
      const h = context.history
      return browserAddress(h?.entries[h.index]?.url ?? context.url)?.origin === target
    }
    if (target === applicationId) {
      update('file', { paused: true })
      return
    }
    if (pending && matches(contexts.web)) {
      restoreBranch()
      if (matches(parked?.web)) update('web', { paused: true })
      return
    }
    if (matches(contexts.web)) update('web', { paused: true })
    if (parked && matches(parked.web))
      setParked({ ...parked, web: { ...parked.web, paused: true } })
  })
  useEffect(() => subscribeMaintenance((target) => stopForMaintenance(target)), [])
  const resume = (): void => {
    // Recreate only the stopped guest. Never replay a POST, popup or download.
    const url = entry?.method === 'GET' && browserAddress(entry.url)?.href
    if (active === 'file') {
      fileRef.current = null
      update('file', {
        paused: false,
        url: initial,
        attempt: current.attempt + 1,
        history: undefined,
        load: undefined
      })
      if (contexts.web) setBoundary(0)
    } else {
      setContexts((old) => ({
        ...old,
        web: url || !applicationId ? webContext(url || '', current.attempt + 1) : undefined
      }))
      if (!url && applicationId) {
        setBoundary(undefined)
        setActive('file')
      }
    }
  }
  const handleLoad = (engine: Engine, load: SourcePreviewLoadState): void => {
    update(engine, { load })
    // A title or history snapshot can also describe Chromium's error document.
    // Only a successful top-level load may discard the live forward branch.
    if (engine === 'web' && (pending || parked) && load.phase !== 'loading') {
      setPending(false)
      setActive('web')
      if (load.phase === 'loaded') setParked(undefined)
    }
  }
  const discardForward = (): void => {
    setBoundary(undefined)
    setContexts((old) => ({ ...old, web: undefined }))
  }
  const startWeb = (url: string): void => {
    if (active === 'web' && current.paused) {
      setContexts((old) => ({ ...old, web: webContext(url, current.attempt + 1) }))
      return
    }
    if (applicationId && contexts.web && !pending) setParked({ web: contexts.web, boundary })
    setContexts((old) => ({ ...old, web: webContext(url, (old.web?.attempt ?? 0) + 1) }))
    if (applicationId) {
      setBoundary(contexts.file.history?.index)
      setPending(true)
    } else setActive('web')
  }
  return {
    active,
    contexts,
    parked,
    pending,
    boundary,
    fileRef,
    update,
    setActive,
    startWeb,
    discardForward,
    restoreBranch,
    resume,
    handleLoad
  }
}

import { useRef, useLayoutEffect } from 'react'
import type { WebviewTag } from 'electron'
import type { HostedControls } from './HostedBrowser'
import type { useBrowserBranches } from './use-browser-branches'
import { isHostedBrowserClient } from '@/lib/browser/browser-library'

type Branches = ReturnType<typeof useBrowserBranches>
type Native = React.RefObject<WebviewTag | null>
type Hosted = React.RefObject<HostedControls | null>
type BrowserControls = {
  hosted: boolean
  hostedFile: Hosted
  hostedWeb: Hosted
  webRef: Native
  controls: Record<'file' | 'web', Native | Hosted>
  ref: Native | Hosted
}
export function useBrowserControls({
  active,
  contexts,
  fileRef
}: Pick<Branches, 'active' | 'contexts' | 'fileRef'>): BrowserControls {
  const hosted = isHostedBrowserClient()
  const hostedFile = useRef<HostedControls | null>(null)
  const fallbackHost = useRef<HostedControls | null>(null)
  const fallbackGuest = useRef<WebviewTag | null>(null)
  const hostedWeb = contexts.web?.host ?? fallbackHost
  const webRef = contexts.web?.native ?? fallbackGuest
  // Both engines implement the same navigation commands. Keep native-only
  // DOM and hosted-only transport operations on their own handles.
  const controls = hosted ? { file: hostedFile, web: hostedWeb } : { file: fileRef, web: webRef }
  return { hosted, hostedFile, hostedWeb, webRef, controls, ref: controls[active] }
}

export function useDesktopPresentation(
  { hosted, webRef, ref }: BrowserControls,
  { active, contexts, fileRef }: Pick<Branches, 'active' | 'contexts' | 'fileRef'>,
  container: React.RefObject<HTMLDivElement | null>,
  zoom: number,
  hidden: boolean,
  reportFailure: () => void
): void {
  const current = contexts[active] ?? contexts.file
  useLayoutEffect(() => {
    if (!hosted && current.load?.phase === 'loaded') {
      try {
        ;(active === 'web' ? webRef : fileRef).current?.setZoomFactor(zoom / 100)
      } catch {
        /* Attaching */
      }
    }
  }, [zoom, active, current.load, hosted, webRef, fileRef])
  useLayoutEffect(() => {
    if (hosted || !container.current) return
    const parent = container.current
    const sync = (): void => {
      for (const guest of [fileRef.current, webRef.current]) {
        if (!guest?.isConnected) continue
        const concealed = guest !== ref.current || hidden || !parent.clientWidth
        if (concealed) guest.blur()
        try {
          if (concealed === guest.isAudioMuted()) continue
          guest.setAudioMuted(concealed)
          if (concealed) {
            void guest
              .executeJavaScript(
                "document.querySelectorAll('audio,video').forEach(media => media.pause())"
              )
              .catch(() => {
                if (guest.isConnected && guest === ref.current && !guest.isLoading())
                  reportFailure()
              })
          }
        } catch {
          /* The guest is attaching. */
        }
      }
    }
    sync()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(sync)
    observer.observe(parent)
    return () => observer.disconnect()
  }, [container, ref, hidden, hosted, current.load, webRef, fileRef, reportFailure])
}

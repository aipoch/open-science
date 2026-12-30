import { createPortal } from 'react-dom'
import { BrowserPaneContext } from './browser-file-context'
import { useId, useContext, useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import type {
  WebviewTag,
  DidStartNavigationEvent,
  DidFrameNavigateEvent,
  DidNavigateInPageEvent,
  DidFailLoadEvent
} from 'electron'
import {
  SOURCE_PREVIEW_PARTITION,
  type BrowserGuestEvent,
  type SourcePreviewLoadState
} from '../../../../shared/source-preview'
import { PreviewActionMenuAdapterContext } from '@/pages/workspace/preview-actions/preview-action-adapter-context'

// A connected custom element can still be waiting for Electron's asynchronous guest attachment.
const getGuestId = (guest: WebviewTag): number | undefined => {
  try {
    return guest.getWebContentsId()
  } catch {
    return undefined
  }
}

// Own one connected guest for the lifetime of a source tab. React never writes its src on updates;
// StrictMode's effect replay only replaces subscriptions, not the DOM node or browsing context.
export const DesktopBrowser = ({
  sourceUrl,
  concealed = false,
  title,
  webviewRef,
  partition = SOURCE_PREVIEW_PARTITION,
  onBrowserEvent,
  onState
}: {
  sourceUrl: string
  concealed?: boolean
  title: string
  webviewRef: RefObject<WebviewTag | null>
  partition?: string
  onBrowserEvent?: (event: BrowserGuestEvent) => void
  onState: (state: SourcePreviewLoadState) => void
}): React.JSX.Element => {
  const handlers = useRef({ onState, onBrowserEvent })
  useLayoutEffect(() => {
    handlers.current = { onState, onBrowserEvent }
  }, [onState, onBrowserEvent])
  const hostRef = useRef<HTMLDivElement>(null)
  const inPane = useContext(BrowserPaneContext)
  const anchor = '--browser-' + useId().replace(/[^a-z0-9_-]/gi, '')
  const dock = inPane && typeof CSS !== 'undefined' && CSS.supports('position-anchor', anchor)
  const adapter = useContext(PreviewActionMenuAdapterContext)
  useLayoutEffect(() => {
    const host = hostRef.current!
    const previous = webviewRef.current
    if (
      previous?.parentElement === host &&
      (previous.getAttribute('data-source-url') !== sourceUrl ||
        previous.getAttribute('partition') !== partition)
    )
      previous.remove()
    const guest =
      webviewRef.current?.parentElement === host
        ? webviewRef.current
        : (document.createElement('webview') as WebviewTag)
    webviewRef.current = guest
    let navigationId = 0
    let lastState: SourcePreviewLoadState = {
      sourceUrl,
      currentUrl: sourceUrl,
      navigationId,
      phase: 'loading'
    }
    const publish = (state: SourcePreviewLoadState): void => {
      lastState = state
      handlers.current.onState(state)
    }
    const start = (event: DidStartNavigationEvent): void => {
      if (event.isMainFrame && !event.isInPlace)
        publish({
          sourceUrl,
          currentUrl: event.url,
          navigationId: ++navigationId,
          phase: 'loading'
        })
    }
    const navigate = (event: DidFrameNavigateEvent): void => {
      if (!event.isMainFrame) return
      // A committed 4xx or 5xx document can be interactive, e.g. a verification page.
      // Keep it visible and let did-fail-load report actual navigation failures.
      publish({ sourceUrl, currentUrl: event.url, navigationId, phase: 'loaded' })
    }
    const inPage = (event: DidNavigateInPageEvent): void => {
      if (event.isMainFrame) publish({ ...lastState, currentUrl: event.url })
    }
    const fail = (event: DidFailLoadEvent): void => {
      if (!event.isMainFrame || event.errorCode === -3) return
      publish({
        sourceUrl,
        currentUrl: event.validatedURL || lastState.currentUrl,
        navigationId,
        phase: 'failed',
        failure: [-20, -22, -27, -30, -32].includes(event.errorCode)
          ? 'blocked'
          : event.errorCode <= -200 && event.errorCode > -300
            ? 'certificate'
            : 'network',
        errorCode: event.errorCode,
        errorDescription: event.errorDescription
      })
    }
    const gone = (): void =>
      publish({
        sourceUrl,
        currentUrl: lastState.currentUrl,
        navigationId,
        phase: 'failed',
        failure: 'process-gone'
      })
    guest.addEventListener('did-start-navigation', start)
    guest.addEventListener('did-frame-navigate', navigate)
    guest.addEventListener('did-navigate-in-page', inPage)
    guest.addEventListener('did-fail-load', fail)
    guest.addEventListener('render-process-gone', gone)
    const unsubscribeBlocked = window.api.sourcePreview?.onNavigationBlocked?.((request) => {
      if (
        !guest.isConnected ||
        request.guestId !== getGuestId(guest) ||
        request.navigationId !== navigationId
      )
        return
      publish({
        sourceUrl,
        currentUrl: request.url,
        navigationId,
        phase: 'failed',
        failure: 'navigation-blocked'
      })
    })
    const unsubscribeBrowser = window.api.sourcePreview?.onBrowserEvent?.((event) => {
      if (guest.isConnected && event.guestId === getGuestId(guest))
        if (event.type === 'link-menu') {
          const bounds = guest.getBoundingClientRect()
          handlers.current.onBrowserEvent?.({
            ...event,
            x: event.x - bounds.left,
            y: event.y - bounds.top
          })
        } else handlers.current.onBrowserEvent?.(event)
    })
    if (!guest.hasAttribute('src')) {
      guest.setAttribute('data-source-preview-frame', '')
      guest.setAttribute('data-source-url', sourceUrl)
      guest.setAttribute('class', 'absolute inset-0 flex size-full bg-bg-000')
      guest.setAttribute('partition', partition)
      guest.setAttribute('src', sourceUrl)
      host.appendChild(guest)
    }
    return () => {
      unsubscribeBrowser?.()
      unsubscribeBlocked?.()
      guest.removeEventListener('did-start-navigation', start)
      guest.removeEventListener('did-frame-navigate', navigate)
      guest.removeEventListener('did-navigate-in-page', inPage)
      guest.removeEventListener('did-fail-load', fail)
      guest.removeEventListener('render-process-gone', gone)
    }
  }, [sourceUrl, webviewRef, partition])
  useEffect(() => {
    if (concealed) return
    const previousFocus = document.activeElement
    let secondFrame: number | undefined
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => {
        const guest = webviewRef.current
        if (
          !guest?.isConnected ||
          (document.activeElement !== previousFocus && document.activeElement !== document.body) ||
          document.activeElement?.matches('input, textarea, [contenteditable=true]') ||
          guest.closest('[hidden], [inert]') ||
          guest.getClientRects().length === 0
        )
          return
        guest.focus()
      })
    })
    return () => {
      cancelAnimationFrame(firstFrame)
      if (secondFrame !== undefined) cancelAnimationFrame(secondFrame)
    }
  }, [concealed, webviewRef])
  useEffect(() => {
    webviewRef.current?.setAttribute('title', title)
  }, [title, webviewRef, sourceUrl, partition])
  useEffect(
    () =>
      window.api.sourcePreview?.onContextMenu((request) => {
        const guest = webviewRef.current
        if (
          !adapter ||
          !guest?.isConnected ||
          guest.closest('[hidden], [inert]') ||
          guest.getClientRects().length === 0
        )
          return
        // This synchronous API is used only for a user-initiated context menu, never layout or polling.
        if (request.guestId !== getGuestId(guest)) return
        if (!Number.isFinite(request.x) || !Number.isFinite(request.y)) return
        // Electron reports guest/OOPIF context-menu coordinates in the host viewport.
        // Main has already normalized DIP by host zoom; adding the guest offset doubles it.
        adapter.openContextMenu({ x: request.x, y: request.y }, guest)
      }),
    [adapter, webviewRef]
  )
  if (!dock) return <div ref={hostRef} className="absolute inset-0" />
  // moveBefore preserves the custom element but Electron tears down its
  // inner WebContents on disconnect. Move only the layout anchor. Native
  // CSS anchor sizing also follows splitter drags, zoom and hidden panes.
  return (
    <>
      <div className="absolute inset-0" style={{ anchorName: anchor }} aria-owns={anchor} />
      {createPortal(
        <div
          id={anchor}
          ref={hostRef}
          hidden={concealed}
          className="fixed z-1 overflow-hidden [pointer-events:var(--browser-pointer-events,inherit)]"
          style={{
            positionAnchor: anchor,
            top: 'anchor(top)',
            left: 'anchor(left)',
            width: 'anchor-size(width, 0px)',
            height: 'anchor-size(height, 0px)',
            positionVisibility: 'anchors-visible'
          }}
        />,
        document.body
      )}
    </>
  )
}

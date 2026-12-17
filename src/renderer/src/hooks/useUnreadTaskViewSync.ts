import { useEffect } from 'react'

import type { UnreadTaskViewState } from '../../../shared/notifications'
import { STREAMDOWN_FULLSCREEN_SELECTOR } from '@/components/streamdown/dom-selectors'
import {
  hasOpenRegisteredBlockingOverlay,
  subscribeBlockingOverlays
} from '@/lib/global-observer-skip'
import { useNavigationStore } from '@/stores/navigation-store'
import { useSessionStore } from '@/stores/session-store'

type UnreadTaskViewSyncOptions = {
  isSessionContentVisible: boolean
}

const BLOCKING_OVERLAY_SELECTOR = `[role="dialog"], [role="alertdialog"], ${STREAMDOWN_FULLSCREEN_SELECTOR}`

const isEffectivelyOpenOverlay = (element: Element): boolean =>
  element.getAttribute('data-state') !== 'closed' &&
  element.closest('[aria-hidden="true"], [hidden]') === null

// Visibility means the conversation can actually be read, not merely that its route is mounted.
// Dialogs and fullscreen viewers therefore suppress acknowledgement until they close.
const isBlockingOverlayOpen = (): boolean =>
  hasOpenRegisteredBlockingOverlay() ||
  [...document.querySelectorAll<HTMLElement>(BLOCKING_OVERLAY_SELECTOR)].some(
    isEffectivelyOpenOverlay
  )

const collectBlockingOverlays = (root: Element): Element[] => {
  if (root.id === 'root') return []
  const matchesSelf = root.matches(BLOCKING_OVERLAY_SELECTOR)
  if (root.firstElementChild === null) return matchesSelf ? [root] : []
  const descendants = [...root.querySelectorAll<HTMLElement>(BLOCKING_OVERLAY_SELECTOR)]
  return matchesSelf ? [root, ...descendants] : descendants
}

// Projects a session only when navigation, project ownership, hydration, and DOM occlusion all agree
// that the non-pending conversation is the content the user can currently inspect.
const projectVisibleSessionId = (isSessionContentVisible: boolean): string | undefined => {
  const sessionState = useSessionStore.getState()
  const navigationState = useNavigationStore.getState()
  const selectedSessionId = sessionState.selectedSessionId
  const selectedSession = sessionState.sessions.find(
    (session) => session.id === selectedSessionId && !session.isPending
  )
  return isSessionContentVisible &&
    !isBlockingOverlayOpen() &&
    navigationState.view === 'workspace' &&
    navigationState.activeProjectId !== undefined &&
    selectedSession !== undefined &&
    selectedSession.projectId === navigationState.activeProjectId
    ? selectedSession.id
    : undefined
}

// Projects only what the renderer can authoritatively observe: whether one conversation is visible.
const projectViewState = (isSessionContentVisible: boolean): UnreadTaskViewState => {
  const visibleSessionId = projectVisibleSessionId(isSessionContentVisible)

  return visibleSessionId ? { visibleSessionId } : {}
}

// The normalized visibility projection has a stable JSON key for suppressing duplicate IPC.
const projectionKey = (state: UnreadTaskViewState): string => JSON.stringify(state)

// Main owns unread state. Renderer publishes only current visibility and answers fresh probes.
export const useUnreadTaskViewSync = ({
  isSessionContentVisible
}: UnreadTaskViewSyncOptions): void => {
  useEffect(() => {
    const syncViewState = window.api.notifications.syncViewState

    if (!syncViewState) return

    let lastProjection: string | undefined

    const publish = (challengeId?: number): void => {
      if (challengeId !== undefined) {
        // A probe is a latency-sensitive visibility acknowledgement, not a second full projection.
        const visibleSessionId = projectVisibleSessionId(isSessionContentVisible)
        syncViewState({
          challengeId,
          ...(visibleSessionId ? { visibleSessionId } : {})
        })
        return
      }

      const state = projectViewState(isSessionContentVisible)
      const key = projectionKey(state)

      if (key === lastProjection) return
      lastProjection = key

      syncViewState(state)
    }

    const sync = (): void => publish()

    sync()
    // Streaming updates replace session objects on every chunk; only selection changes visibility.
    const unsubscribeSessions = useSessionStore.subscribe((state, previousState) => {
      if (state.selectedSessionId === previousState.selectedSessionId) return
      sync()
    })
    const unsubscribeNavigation = useNavigationStore.subscribe(sync)
    const removeProbeListener = window.api.notifications.onViewProbe?.((challengeId) => {
      if (Number.isSafeInteger(challengeId) && challengeId > 0) publish(challengeId)
    })
    // Inline workspace modals register via overlay-layer, while portaled dialogs and fullscreen
    // viewers mount under document.body. Observe direct body children shallowly and track
    // attributes only on discovered portal overlays instead of the entire app subtree.
    const trackedBodyPortals = new Map<Element, MutationObserver>()

    const trackBodyChild = (node: Node): boolean => {
      if (!(node instanceof Element) || trackedBodyPortals.has(node)) return false
      const overlays = collectBlockingOverlays(node)
      if (overlays.length === 0) return false

      const attrObserver = new MutationObserver(sync)
      const observed = new Set<Element>()
      for (const overlay of overlays) {
        for (
          let current: Element | null = overlay;
          current && current !== document.body;
          current = current.parentElement
        ) {
          if (observed.has(current)) continue
          observed.add(current)
          attrObserver.observe(current, {
            attributes: true,
            attributeFilter: ['aria-hidden', 'data-state', 'hidden', 'role']
          })
          if (current === node) break
        }
      }
      trackedBodyPortals.set(node, attrObserver)
      return true
    }

    const untrackBodyChild = (node: Node): boolean => {
      if (!(node instanceof Element)) return false
      const observer = trackedBodyPortals.get(node)
      if (!observer) return false
      observer.disconnect()
      trackedBodyPortals.delete(node)
      return true
    }

    for (const child of document.body.children) {
      trackBodyChild(child)
    }

    const bodyObserver = new MutationObserver((mutations) => {
      let changed = false
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (trackBodyChild(node)) changed = true
        }
        for (const node of mutation.removedNodes) {
          if (untrackBodyChild(node)) changed = true
        }
      }
      if (changed) sync()
    })

    bodyObserver.observe(document.body, { childList: true })
    // Layout cleanup unregisters an inline dialog before React removes its DOM node.
    // Read the final DOM once per commit, including when one dialog replaces another.
    let overlaySyncPending = false
    const unsubscribeOverlays = subscribeBlockingOverlays(() => {
      if (overlaySyncPending) return
      overlaySyncPending = true
      queueMicrotask(() => {
        if (!overlaySyncPending) return
        overlaySyncPending = false
        sync()
      })
    })

    return () => {
      overlaySyncPending = false
      unsubscribeSessions()
      unsubscribeNavigation()
      removeProbeListener?.()
      bodyObserver.disconnect()
      for (const observer of trackedBodyPortals.values()) observer.disconnect()
      trackedBodyPortals.clear()
      unsubscribeOverlays()
    }
  }, [isSessionContentVisible])
}

import { useLayoutEffect, useRef, type RefObject } from 'react'

import { followScrollBottomTop, isAtFollowScrollBottom } from './follow-notebook-scroll'

// Distance from the bottom inside which scroll events still read geometry while not following.
// It must exceed FOLLOW_SCROLL_EDGE_PX so the observer reports "near" before the edge is reached.
const NEAR_BOTTOM_PX = 64
const BELOW_ROOT_PX = 1_000_000

type FollowScrollOptions = {
  onFollowingChange?: (following: boolean) => void
  // Reset follow on explicit navigation; revealing history starts away from the live tail.
  resetKey?: string | number
  followOnReset?: boolean
}

// Keeps a scroller pinned to the latest content while the caller allows follow. User movement
// away from the bottom pauses; returning to the bottom resumes.
export const useFollowScrollBottom = (
  enabled: boolean,
  options: FollowScrollOptions = {}
): RefObject<HTMLDivElement | null> => {
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const followingRef = useRef(options.followOnReset ?? true)
  const autoscrollingRef = useRef(false)
  const enabledRef = useRef(enabled)
  const autoscrollFrameRef = useRef<number | undefined>(undefined)
  const followingChangeRef = useRef(options.onFollowingChange)
  const resetKeyRef = useRef(options.resetKey)

  const bindingRef = useRef<
    | {
        viewport: HTMLDivElement
        content: Element | null
        scrollToEnd: () => void
        cleanup: () => void
      }
    | undefined
  >(undefined)

  useLayoutEffect(() => {
    followingChangeRef.current = options.onFollowingChange
    const updateFollowing = (following: boolean): void => {
      if (followingRef.current === following) return
      followingRef.current = following
      followingChangeRef.current?.(following)
    }
    const resetRequested = resetKeyRef.current !== options.resetKey
    resetKeyRef.current = options.resetKey
    if (resetRequested) updateFollowing(options.followOnReset ?? true)
    const wasEnabled = enabledRef.current
    const hasResizeObserver = typeof ResizeObserver !== 'undefined'
    enabledRef.current = enabled
    const viewport = viewportRef.current
    const content = viewport?.firstElementChild ?? null
    const previous = bindingRef.current
    if (previous && previous.viewport === viewport && previous.content === content) {
      if (
        enabled &&
        followingRef.current &&
        (resetRequested || !wasEnabled || !hasResizeObserver)
      ) {
        previous.scrollToEnd()
      }
      return
    }
    previous?.cleanup()
    bindingRef.current = undefined
    if (!viewport) return

    let lastScrollTop = viewport.scrollTop

    const clearAutoscroll = (): void => {
      if (autoscrollFrameRef.current === undefined) return
      window.cancelAnimationFrame(autoscrollFrameRef.current)
      autoscrollFrameRef.current = undefined
    }

    const scrollToEnd = (): void => {
      const nextTop = followScrollBottomTop(viewport)
      if (Math.abs(viewport.scrollTop - nextTop) <= 0.5) {
        // Layout can clamp the viewport to a shorter bottom without a programmatic write.
        // Record that offset before its delayed scroll event meets the next content resize.
        lastScrollTop = viewport.scrollTop
        return
      }
      autoscrollingRef.current = true
      viewport.scrollTop = nextTop
      lastScrollTop = viewport.scrollTop
      clearAutoscroll()
      autoscrollFrameRef.current = window.requestAnimationFrame(() => {
        autoscrollFrameRef.current = undefined
        autoscrollingRef.current = false
      })
    }

    // Reading scroll geometry in a scroll handler forces the layout that virtualized lists dirty
    // on every frame. While not following, only a return to the bottom matters, so an observer
    // watches whether content extends past the near-bottom band and the handler skips the read
    // until it does not. Without IntersectionObserver every event reads, as before.
    let farFromBottom = false
    let nearObserver: IntersectionObserver | undefined
    let observedClientHeight = -1
    const observeNearBottom = (): void => {
      if (typeof IntersectionObserver === 'undefined' || !content) return
      const clientHeight = viewport.clientHeight
      if (clientHeight === observedClientHeight) return
      observedClientHeight = clientHeight
      nearObserver?.disconnect()
      // The root band starts NEAR_BOTTOM_PX below the viewport bottom; content intersecting it
      // ends farther from the bottom than that.
      nearObserver = new IntersectionObserver(
        (entries) => {
          const entry = entries.at(-1)
          if (!entry) return
          farFromBottom = entry.isIntersecting
          if (!farFromBottom) handleScroll()
        },
        {
          root: viewport,
          rootMargin: `${-(clientHeight + NEAR_BOTTOM_PX)}px 0px ${BELOW_ROOT_PX}px 0px`
        }
      )
      nearObserver.observe(content)
    }

    const handleScroll = (): void => {
      if (!enabledRef.current) return
      if (farFromBottom && !followingRef.current) return
      const atBottom = isAtFollowScrollBottom(viewport)
      const movedUp = viewport.scrollTop < lastScrollTop - 0.5
      lastScrollTop = viewport.scrollTop
      // A delayed scroll event can arrive after streamed content grew again. Its unchanged
      // offset is not a user departure; only an actual upward move suspends active follow.
      if (autoscrollingRef.current && !movedUp) return
      // A user move ends the pending programmatic-scroll guard immediately.
      clearAutoscroll()
      autoscrollingRef.current = false
      updateFollowing(atBottom || (followingRef.current && !movedUp))
    }

    const handleContentResize = (): void => {
      observeNearBottom()
      if (enabledRef.current && followingRef.current) scrollToEnd()
    }

    if (enabled && followingRef.current) scrollToEnd()

    viewport.addEventListener('scroll', handleScroll, { passive: true })
    const observer =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(handleContentResize)
    observer?.observe(viewport)
    if (content) observer?.observe(content)
    observeNearBottom()

    const cleanup = (): void => {
      viewport.removeEventListener('scroll', handleScroll)
      observer?.disconnect()
      nearObserver?.disconnect()
      clearAutoscroll()
      autoscrollingRef.current = false
    }
    bindingRef.current = { viewport, content, scrollToEnd, cleanup }
  })

  useLayoutEffect(
    () => () => {
      bindingRef.current?.cleanup()
      bindingRef.current = undefined
    },
    []
  )

  return viewportRef
}

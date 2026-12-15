import {
  startTransition,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject
} from 'react'

import { useMessageScroller, useMessageScrollerScrollable } from '@/components/ui/message-scroller'

import { hidesBehindPresentationBarrier } from './workspace-conversation-items'
import type { WorkspaceConversationTimelineItem } from './workspace-conversation-timeline'
import { findMessageTarget } from './workspace-run-marks'

const TRANSCRIPT_WINDOW_SIZE = 80
// Native keyboard scrolling may start after the first paint. Keep a bounded input
// signal until movement, rather than assuming an ordering between scroll and rAF.
const SCROLL_INPUT_TIMEOUT_MS = 500

type TranscriptWindowState = {
  scopeId: string | undefined
  itemCount: number
  start: number
  end: number
  anchorId?: string
  anchorIndexOffset?: number
  followEnd?: boolean
  finding?: boolean
}

type ReadingAnchor = { scopeId: string | undefined; messageId: string; offset: number }
type FindSnapshot = {
  window: TranscriptWindowState
  scrollTop: number
  anchor?: ReadingAnchor
  target?: ReadingAnchor
  followEndReached?: boolean
  followEnd?: boolean
}

// Use the registered transcript nodes, including standalone activities, as the reading boundary.
const captureReadingAnchor = (
  scopeId: string | undefined,
  viewport: HTMLDivElement | null
): ReadingAnchor | undefined => {
  if (!viewport) return undefined
  const bounds = viewport.getBoundingClientRect()
  for (const node of viewport.querySelectorAll<HTMLElement>('[data-message-id]')) {
    const rect = node.getBoundingClientRect()
    if (node.dataset.messageId && rect.bottom > bounds.top && rect.top < bounds.bottom) {
      return { scopeId, messageId: node.dataset.messageId, offset: rect.top - bounds.top }
    }
  }
  return undefined
}

const useTranscriptWindow = (
  scopeId: string | undefined,
  items: readonly WorkspaceConversationTimelineItem[],
  presentationBarrierIndex: number,
  viewportRef: RefObject<HTMLDivElement | null>,
  followingPaused = false,
  initialWindowSize = TRANSCRIPT_WINDOW_SIZE
): {
  entries: Array<{ item: WorkspaceConversationTimelineItem; itemIndex: number }>
  end: number
  revealMessage: (messageId: string) => void
  revealAll: () => void
  revealEarlier: () => void
  restoreWindow: () => void
  expandAtScrollEdge: (previousScrollTop: number) => void
  followEnd: () => void
  isFollowingEnd: boolean
  recordUserScroll: (dragging?: boolean) => void
  finishUserScroll: () => void
} => {
  const [state, setState] = useState<TranscriptWindowState>(() => ({
    scopeId: undefined,
    itemCount: 0,
    start: 0,
    end: 0
  }))
  const pendingTargetRef = useRef<ReadingAnchor | undefined>(undefined)
  const previousPauseRef = useRef({ scopeId, paused: followingPaused })
  const readingAnchorRef = useRef<ReadingAnchor | undefined>(undefined)
  const findRestoreRef = useRef<FindSnapshot | undefined>(undefined)
  const pendingFindRevealAnchorRef = useRef<
    { scopeId: string | undefined; followEnd: boolean; anchor?: ReadingAnchor } | undefined
  >(undefined)
  const scrollInputRef = useRef<
    | { top: number; height: number; width: number; contentHeight: number; dragging: boolean }
    | undefined
  >(undefined)
  const scrollInputTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const finding = state.scopeId === scopeId && state.finding === true
  const initialStart = Math.max(0, items.length - initialWindowSize)
  if (state.scopeId !== scopeId) {
    setState({
      scopeId,
      itemCount: items.length,
      start: initialStart,
      end: items.length,
      followEnd: true
    })
  }
  useLayoutEffect(() => {
    readingAnchorRef.current = undefined
    pendingTargetRef.current = undefined
    findRestoreRef.current = undefined
    pendingFindRevealAnchorRef.current = undefined
    scrollInputRef.current = undefined
    return () => {
      clearTimeout(scrollInputTimerRef.current)
      scrollInputRef.current = undefined
    }
  }, [scopeId])
  const stateMatchesScope = state.scopeId === scopeId && state.itemCount > 0
  const wasPinnedToEnd =
    !followingPaused &&
    stateMatchesScope &&
    state.followEnd !== false &&
    state.end === state.itemCount
  const retainedWindowSize = Math.max(initialWindowSize, state.end - state.start)
  const retainedStart =
    stateMatchesScope && state.anchorId ? items.findIndex((item) => item.id === state.anchorId) : -1
  const start = finding
    ? 0
    : stateMatchesScope
      ? wasPinnedToEnd
        ? Math.max(0, items.length - retainedWindowSize)
        : retainedStart >= 0
          ? Math.max(0, retainedStart - (state.anchorIndexOffset ?? 0))
          : Math.min(state.start, Math.max(0, items.length - retainedWindowSize))
      : initialStart
  const end = finding
    ? items.length
    : stateMatchesScope
      ? wasPinnedToEnd
        ? items.length
        : Math.min(start + retainedWindowSize, items.length)
      : items.length

  // A short tail must still let the reader scroll up after a resize or row collapse.
  useLayoutEffect(() => {
    const viewport = viewportRef.current
    if (
      !viewport ||
      initialWindowSize === TRANSCRIPT_WINDOW_SIZE ||
      start === 0 ||
      end !== items.length ||
      presentationBarrierIndex >= 0 ||
      followingPaused ||
      state.followEnd === false
    )
      return
    const fillViewport = (): void => {
      if (viewport.clientHeight > 0 && viewport.scrollHeight <= viewport.clientHeight) {
        setState({
          scopeId,
          itemCount: items.length,
          start: Math.max(0, start - (end - start)),
          end,
          followEnd: true
        })
      }
    }
    fillViewport()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(fillViewport)
    observer.observe(viewport)
    if (viewport.firstElementChild) observer.observe(viewport.firstElementChild)
    return () => observer.disconnect()
  }, [
    end,
    followingPaused,
    initialWindowSize,
    items.length,
    presentationBarrierIndex,
    scopeId,
    start,
    state.followEnd,
    viewportRef
  ])

  // Preserve mounted reading rows as well as scrollTop during an explicit interaction pause.
  // Persist the release so ending the pause alone cannot jump to a newer bounded tail.
  useLayoutEffect(() => {
    const previous = previousPauseRef.current
    previousPauseRef.current = { scopeId, paused: followingPaused }
    const viewport = viewportRef.current
    if (followingPaused) {
      readingAnchorRef.current = captureReadingAnchor(scopeId, viewport)
      // Synchronize the external pause before paint so tail replacement cannot evict reading rows.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setState((current) =>
        current.followEnd === false ? current : { ...current, followEnd: false }
      )
    } else if (
      previous.scopeId === scopeId &&
      previous.paused &&
      !finding &&
      viewport &&
      viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 0.5
    ) {
      // Native scrollbar arrival publishes the primitive state before the parent's scroll
      // callback rerenders. Reconcile after that callback, including its queued window expansion.
      setState((current) =>
        current.end === items.length ? { ...current, followEnd: true } : current
      )
      readingAnchorRef.current = undefined
      pendingTargetRef.current = undefined
    }
  }, [followingPaused, scopeId, viewportRef, finding, items.length])

  const revealMessage = useCallback(
    (messageId: string): void => {
      const itemIndex = items.findIndex(
        (item) =>
          item.id === messageId || (item.type === 'message' && item.message.id === messageId)
      )
      if (itemIndex < 0) return

      const nextStart = Math.max(0, itemIndex - Math.floor(TRANSCRIPT_WINDOW_SIZE / 4))
      const anchor = { scopeId, messageId, offset: 0 }
      readingAnchorRef.current = anchor
      const snapshot = findRestoreRef.current
      if (snapshot && snapshot.window.scopeId === scopeId) {
        snapshot.target = anchor
        snapshot.followEnd = false
        return
      }
      if (viewportRef.current && findMessageTarget(viewportRef.current, messageId)) {
        setState({
          scopeId,
          itemCount: items.length,
          start,
          end,
          anchorId: items[start]?.id,
          followEnd: false
        })
        return
      }
      pendingTargetRef.current = anchor
      setState({
        scopeId,
        itemCount: items.length,
        start: nextStart,
        anchorId: items[nextStart]?.id,
        followEnd: false,
        end: Math.min(items.length, nextStart + TRANSCRIPT_WINDOW_SIZE)
      })
    },
    [end, items, scopeId, start, viewportRef]
  )

  const revealAll = useCallback((): void => {
    const viewport = viewportRef.current
    const anchor = captureReadingAnchor(scopeId, viewport)
    const wasFollowEnd = stateMatchesScope ? state.followEnd !== false : true
    if (!findRestoreRef.current || findRestoreRef.current.window.scopeId !== scopeId) {
      findRestoreRef.current = {
        window: {
          scopeId,
          itemCount: items.length,
          start,
          end,
          anchorId: stateMatchesScope ? state.anchorId : items[start]?.id,
          anchorIndexOffset: stateMatchesScope ? state.anchorIndexOffset : 0,
          followEnd: wasFollowEnd
        },
        scrollTop: viewport?.scrollTop ?? 0,
        anchor
      }
    }
    if (!finding && (start > 0 || end < items.length)) {
      pendingFindRevealAnchorRef.current = {
        scopeId,
        followEnd: wasFollowEnd,
        anchor
      }
    }
    setState({ scopeId, itemCount: items.length, start: 0, end: items.length, finding: true })
  }, [
    end,
    finding,
    items,
    scopeId,
    start,
    state.anchorId,
    state.anchorIndexOffset,
    state.followEnd,
    stateMatchesScope,
    viewportRef
  ])

  const revealEarlier = useCallback((): void => {
    const anchor = captureReadingAnchor(scopeId, viewportRef.current)
    if (anchor) {
      readingAnchorRef.current = anchor
      pendingTargetRef.current = anchor
    }
    const anchorIndex = anchor ? items.findIndex((item) => item.id === anchor.messageId) : -1
    const nextStart = Math.max(0, anchorIndex - TRANSCRIPT_WINDOW_SIZE + 1)
    setState({
      scopeId,
      itemCount: items.length,
      start: nextStart,
      end: Math.min(items.length, nextStart + TRANSCRIPT_WINDOW_SIZE),
      anchorId: items[nextStart]?.id,
      followEnd: false
    })
  }, [items, scopeId, viewportRef])

  const restoreWindow = useCallback((): void => {
    pendingFindRevealAnchorRef.current = undefined
    const snapshot = findRestoreRef.current
    findRestoreRef.current = undefined
    if (!snapshot || snapshot.window.scopeId !== scopeId) return
    if (snapshot.followEnd) {
      readingAnchorRef.current = undefined
      pendingTargetRef.current = undefined
      setState({
        scopeId,
        itemCount: items.length,
        start: initialStart,
        end: items.length,
        followEnd: true
      })
      return
    }

    const viewport = viewportRef.current
    const visibleAnchor = captureReadingAnchor(scopeId, viewport)
    // An explicit run selection wins even if its smooth scroll has not reached the target yet.
    const anchor = snapshot.target
      ? visibleAnchor?.messageId === snapshot.target.messageId
        ? visibleAnchor
        : snapshot.target
      : ((viewport && viewport.scrollTop !== snapshot.scrollTop ? visibleAnchor : undefined) ??
        snapshot.anchor)
    const changedReading =
      snapshot.target !== undefined || anchor?.messageId !== snapshot.anchor?.messageId
    const anchorIndex = anchor ? items.findIndex((item) => item.id === anchor.messageId) : -1
    if (changedReading && anchorIndex >= 0) {
      const nextStart = Math.max(0, anchorIndex - Math.floor(TRANSCRIPT_WINDOW_SIZE / 4))
      pendingTargetRef.current = anchor
      readingAnchorRef.current = anchor
      setState({
        scopeId,
        itemCount: items.length,
        start: nextStart,
        end: Math.min(items.length, nextStart + TRANSCRIPT_WINDOW_SIZE),
        anchorId: items[nextStart]?.id,
        followEnd: false
      })
    } else {
      // Keep the original window (including follow intent) when find did not navigate.
      pendingTargetRef.current = anchor
      setState(snapshot.window)
    }
  }, [initialStart, items, scopeId, viewportRef])

  const finishUserScroll = (): void => {
    clearTimeout(scrollInputTimerRef.current)
    // A no-op must not arm a later, unrelated scroll indefinitely. Viewport changes
    // and content shrinkage invalidate it; scrollbar drags stay armed until release.
    scrollInputTimerRef.current = setTimeout(() => {
      scrollInputRef.current = undefined
      scrollInputTimerRef.current = undefined
    }, SCROLL_INPUT_TIMEOUT_MS)
  }

  const recordUserScroll = (dragging = false): void => {
    const snapshot = findRestoreRef.current
    if (snapshot && snapshot.window.scopeId === scopeId) {
      snapshot.target = undefined
      snapshot.followEnd = false
      return
    }
    const viewport = viewportRef.current
    if (!wasPinnedToEnd || !viewport || viewport.scrollTop <= 0) return
    scrollInputRef.current = {
      top: viewport.scrollTop,
      height: viewport.clientHeight,
      width: viewport.clientWidth,
      contentHeight: viewport.scrollHeight,
      dragging
    }
    clearTimeout(scrollInputTimerRef.current)
    scrollInputTimerRef.current = undefined
    if (!dragging) finishUserScroll()
  }

  const followEnd = (): void => {
    scrollInputRef.current = undefined
    const snapshot = findRestoreRef.current
    if (snapshot && snapshot.window.scopeId === scopeId) {
      snapshot.target = undefined
      snapshot.followEnd = true
      const viewport = viewportRef.current
      snapshot.followEndReached =
        !!viewport && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 0.5
    }
    readingAnchorRef.current = undefined
    pendingTargetRef.current = undefined
    setState({
      scopeId,
      itemCount: items.length,
      start: initialStart,
      end: items.length,
      followEnd: true
    })
  }

  const expandAtScrollEdge = (previousScrollTop: number): void => {
    const viewport = viewportRef.current
    if (!viewport) return
    const input = scrollInputRef.current
    // Streaming growth cannot clamp scrollTop upward. Keep the pending input when
    // the reply grows, so native keyboard movement can still release following.
    const inputStillValid =
      !!input &&
      viewport.clientHeight === input.height &&
      viewport.clientWidth === input.width &&
      viewport.scrollHeight >= input.contentHeight
    const movedIntoHistory = inputStillValid && viewport.scrollTop < input.top
    const keepFollowing = wasPinnedToEnd && !movedIntoHistory
    if (input && (!inputStillValid || (!input.dragging && movedIntoHistory))) {
      scrollInputRef.current = undefined
      clearTimeout(scrollInputTimerRef.current)
    } else if (input) {
      // Growth can anchor the viewport farther down before native input moves it up.
      input.top = viewport.scrollTop
      input.contentHeight = viewport.scrollHeight
    }
    // Pacing can pause window expansion, but must not freeze the reader's scroll position.
    readingAnchorRef.current =
      !finding && keepFollowing ? undefined : captureReadingAnchor(scopeId, viewport)
    if (presentationBarrierIndex >= 0) {
      if (wasPinnedToEnd && movedIntoHistory) {
        setState({
          scopeId,
          itemCount: items.length,
          start,
          end,
          anchorId: items[start]?.id,
          followEnd: false
        })
      }
      return
    }
    const prefetchDistance = Math.max(64, viewport.clientHeight)
    if (finding) {
      const snapshot = findRestoreRef.current
      if (snapshot?.followEnd) {
        const atEnd = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 0.5
        if (atEnd) snapshot.followEndReached = true
        else if (snapshot.followEndReached) snapshot.followEnd = false
      }
      return
    }
    const following =
      !followingPaused &&
      (keepFollowing ||
        (end === items.length &&
          viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 0.5))
    if (following) readingAnchorRef.current = undefined
    let nextStart = start
    let nextEnd = end

    if (
      viewport.scrollTop < previousScrollTop &&
      viewport.scrollTop <= prefetchDistance &&
      start > 0
    ) {
      nextStart = Math.max(0, start - TRANSCRIPT_WINDOW_SIZE)
    } else if (
      viewport.scrollTop > previousScrollTop &&
      viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - prefetchDistance &&
      end < items.length
    ) {
      nextEnd = Math.min(items.length, end + TRANSCRIPT_WINDOW_SIZE)
    }
    const readingId = readingAnchorRef.current?.messageId
    const readingIndex = readingId ? items.findIndex((item) => item.id === readingId) : -1
    const selection = viewport.ownerDocument.getSelection()
    const selectionInside =
      selection &&
      !selection.isCollapsed &&
      ((selection.anchorNode && viewport.contains(selection.anchorNode)) ||
        (selection.focusNode && viewport.contains(selection.focusNode)))
    const focusedRow = viewport.ownerDocument.activeElement?.closest('[data-message-id]')
    // Keep a page of overscan in each direction. A live selection or focused control pins its
    // mounted rows until the reader releases it; whole-window find is handled above.
    if (!selectionInside && !(focusedRow && viewport.contains(focusedRow))) {
      const limit = TRANSCRIPT_WINDOW_SIZE * 2
      if (nextEnd - nextStart > limit) {
        if (viewport.scrollTop < previousScrollTop) nextEnd = nextStart + limit
        else nextStart = nextEnd - limit
        // Trimming after a selection ends must also retain a reader in the middle of the window.
        if (readingIndex >= 0 && (readingIndex < nextStart || readingIndex >= nextEnd)) {
          nextStart = Math.max(0, readingIndex - TRANSCRIPT_WINDOW_SIZE)
          nextEnd = Math.min(items.length, nextStart + limit)
        }
      }
    }
    const anchorIndex =
      readingIndex >= nextStart && readingIndex < nextEnd ? readingIndex : nextStart
    const anchorId = items[anchorIndex]?.id
    const anchorIndexOffset = anchorIndex - nextStart
    if (
      nextStart !== start ||
      nextEnd !== end ||
      !stateMatchesScope ||
      state.followEnd !== following ||
      state.itemCount !== items.length ||
      state.anchorId !== anchorId ||
      state.anchorIndexOffset !== anchorIndexOffset
    ) {
      startTransition(() =>
        setState({
          scopeId,
          itemCount: items.length,
          start: nextStart,
          end: nextEnd,
          anchorId,
          anchorIndexOffset,
          followEnd: following
        })
      )
    }
  }

  useLayoutEffect(() => {
    const viewport = viewportRef.current
    if (!finding || !viewport || start !== 0 || end !== items.length) return
    const pending = pendingFindRevealAnchorRef.current
    if (!pending || pending.scopeId !== scopeId) return
    pendingFindRevealAnchorRef.current = undefined

    let nextTop: number | undefined
    if (pending.followEnd) {
      if (viewport.scrollHeight > viewport.clientHeight) {
        nextTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight)
      }
    } else if (pending.anchor) {
      const target = findMessageTarget(viewport, pending.anchor.messageId)
      if (target) {
        nextTop = Math.max(
          0,
          viewport.scrollTop +
            target.getBoundingClientRect().top -
            viewport.getBoundingClientRect().top -
            pending.anchor.offset
        )
      }
    }
    if (nextTop !== undefined && Math.abs(nextTop - viewport.scrollTop) > 0.5) {
      if (typeof viewport.scrollTo === 'function')
        viewport.scrollTo({ top: nextTop, behavior: 'auto' })
      else viewport.scrollTop = nextTop
    }
    if (findRestoreRef.current && findRestoreRef.current.window.scopeId === scopeId) {
      findRestoreRef.current.scrollTop = viewport.scrollTop
    }
  }, [end, finding, items, scopeId, start, viewportRef])

  useLayoutEffect(() => {
    const anchor = pendingTargetRef.current ?? readingAnchorRef.current
    const viewport = viewportRef.current
    if (!anchor || anchor.scopeId !== scopeId || !viewport || finding) return
    const target = findMessageTarget(viewport, anchor.messageId)
    if (!target) return

    pendingTargetRef.current = undefined
    const top = Math.max(
      0,
      viewport.scrollTop +
        target.getBoundingClientRect().top -
        viewport.getBoundingClientRect().top -
        anchor.offset
    )
    if (typeof viewport.scrollTo === 'function') viewport.scrollTo({ top, behavior: 'auto' })
    else viewport.scrollTop = top
  }, [end, finding, items, scopeId, start, viewportRef])

  const presentationStart = Math.max(0, presentationBarrierIndex - TRANSCRIPT_WINDOW_SIZE + 1)
  const entries =
    presentationBarrierIndex >= 0
      ? items.flatMap((item, itemIndex) => {
          const withinPresentationWindow =
            itemIndex >= presentationStart && itemIndex <= presentationBarrierIndex
          const liveActivityAfterBarrier =
            itemIndex > presentationBarrierIndex && !hidesBehindPresentationBarrier(item)
          return withinPresentationWindow || liveActivityAfterBarrier ? [{ item, itemIndex }] : []
        })
      : items.slice(start, end).map((item, offset) => ({ item, itemIndex: start + offset }))

  return {
    entries,
    end,
    revealMessage,
    revealAll,
    revealEarlier,
    restoreWindow,
    expandAtScrollEdge,
    followEnd,
    recordUserScroll,
    finishUserScroll,
    isFollowingEnd: !finding && !followingPaused && (!stateMatchesScope || wasPinnedToEnd)
  }
}

// Replacing a bounded tail can keep the same row count. Tell the existing scroller to follow
// after that replacement commits; its normal resize/streaming behavior remains authoritative.
const TranscriptEndSync = ({
  scopeId,
  itemCount,
  mountedItemCount,
  following
}: {
  scopeId: string | undefined
  itemCount: number
  mountedItemCount: number
  following: boolean
}): null => {
  const { scrollToEnd } = useMessageScroller()
  const { end: readerAwayFromEnd, paused } = useMessageScrollerScrollable()
  const previousRef = useRef<
    { scopeId: string | undefined; itemCount: number; mountedItemCount: number } | undefined
  >(undefined)
  useLayoutEffect(() => {
    const previous = previousRef.current
    previousRef.current = { scopeId, itemCount, mountedItemCount }
    if (
      following &&
      !paused &&
      !readerAwayFromEnd &&
      previous &&
      previous.scopeId === scopeId &&
      itemCount > previous.itemCount &&
      mountedItemCount === previous.mountedItemCount
    ) {
      // Content processes the replaced rows in a MutationObserver, which can select a new
      // prompt anchor. Restore follow intent after that observer, before the next paint.
      let cancelled = false
      queueMicrotask(() => {
        if (!cancelled) scrollToEnd({ behavior: 'auto' })
      })
      return () => {
        cancelled = true
      }
    }
    return undefined
  }, [following, itemCount, mountedItemCount, paused, readerAwayFromEnd, scopeId, scrollToEnd])
  return null
}

const MessageScrollerFollowIntent = ({
  active,
  onChange,
  onScrollStateChange
}: {
  active: boolean
  onChange?: (following: boolean) => void
  onScrollStateChange?: (paused: boolean, away: boolean) => void
}): null => {
  const { end, paused = false } = useMessageScrollerScrollable()
  useLayoutEffect(() => {
    // A collapse may clamp onto the bottom without the reader choosing to follow.
    onScrollStateChange?.(paused, end)
    if (active) onChange?.(!end && !paused)
  }, [active, end, paused, onChange, onScrollStateChange])
  return null
}

export { useTranscriptWindow, TranscriptEndSync, MessageScrollerFollowIntent }

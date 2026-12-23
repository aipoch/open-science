import { useLayoutEffect, useState, type RefObject } from 'react'

const PIXELS_PER_SECOND = 100

// Keep a fractional position rather than accumulating rounded scrollTop writes.
// Read the moving target in the same loop even while a block is expanding.
const animateViewportToEnd = (
  viewport: HTMLElement,
  onSettled: () => void = () => {}
): (() => void) => {
  let position = viewport.scrollTop
  let previous = performance.now()
  const spacer = viewport.querySelector<HTMLElement>('[data-message-scroller-spacer]')
  const step = (now: number): void => {
    // Respect manual jumps and browser clamping without losing fractional pixels.
    const actual = viewport.scrollTop
    if (actual < position - 1) {
      onSettled()
      return
    }
    if (actual > position + 1) position = actual
    const target = viewport.scrollHeight - viewport.clientHeight - (spacer?.offsetHeight ?? 0)
    const remaining = target - position
    if (remaining > 0) {
      position += Math.min(remaining, (Math.max(0, now - previous) * PIXELS_PER_SECOND) / 1000)
      viewport.scrollTop = position
    }
    previous = now
    if (position < target) frame = requestAnimationFrame(step)
    else onSettled()
  }
  let frame = requestAnimationFrame(step)
  return () => cancelAnimationFrame(frame)
}

// MessageScroller owns user intent and anchors. Substitute only the motion
// while following an expanding reply, including the last few frames after close.
const useLinearMessageScrollerFollow = (
  viewport: HTMLElement | null,
  contentRef: RefObject<HTMLElement | null>,
  following: boolean,
  presenting: boolean
): boolean => {
  const [moving, setMoving] = useState(false)
  const enabled =
    following &&
    (presenting || moving) &&
    typeof ResizeObserver !== 'undefined' &&
    !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  useLayoutEffect(() => {
    const content = contentRef.current
    if (!viewport || !content || !enabled) {
      setMoving(false)
      return
    }
    let cancel: (() => void) | undefined
    const observer = new ResizeObserver(() => {
      if (cancel) return
      setMoving(true)
      cancel = animateViewportToEnd(viewport, () => {
        cancel = undefined
        setMoving(false)
      })
    })
    observer.observe(content)
    return () => {
      observer.disconnect()
      cancel?.()
    }
  }, [enabled, viewport, contentRef])
  return enabled
}

export { animateViewportToEnd, useLinearMessageScrollerFollow }

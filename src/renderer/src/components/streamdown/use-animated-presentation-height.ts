import { useLayoutEffect, useRef, useState, type RefObject } from 'react'

import type { RevealControl } from './use-smooth-streaming-content'

// Limit the moving edge in layout pixels, independently of token density and line wrapping.
const MAX_REVEAL_PX_PER_SECOND = 480
// Span adjacent commits (including short paragraphs) with ~29 frames at 60 Hz.
// Only taller reveals and accumulated travel need longer to respect the speed cap.
const BLOCK_REVEAL_MS = 480
export const revealDuration = (distance: number): number =>
  Math.max(BLOCK_REVEAL_MS, Math.ceil((distance * 1000) / MAX_REVEAL_PX_PER_SECOND))

// Leave the last part of the drain for the mask fade and the final paint.
const retimeHeightTransition = (
  shell: Element,
  duration: number,
  remainingMs?: () => number
): void => {
  const transition = shell
    .getAnimations?.()
    .find(
      (animation) => 'transitionProperty' in animation && animation.transitionProperty === 'height'
    )
  if (!transition) return
  if (transition.startTime === null && transition.timeline?.currentTime != null) {
    transition.startTime = transition.timeline.currentTime
  }
  if (remainingMs) {
    const remaining = Math.max(1, remainingMs() - 100)
    transition.playbackRate = Math.max(1, (duration - Number(transition.currentTime)) / remaining)
  }
}

type AnimatedPresentationHeight = {
  fade: 'open' | 'closed' | undefined
  clearMask: () => void
  attachNode: RefObject<HTMLDivElement | null>
  height: number | undefined
  maskHeight: number
  transition: string
  settle: () => void
}

const useAnimatedPresentationHeight = (
  active: boolean,
  contentLength: number,
  control?: RevealControl
): AnimatedPresentationHeight => {
  const { phase = 'open', onRevealChange, remainingMs } = control ?? {}
  const attachNode = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ height: 0, maskHeight: 0, duration: 0 })
  const previousLength = useRef(active ? 0 : contentLength)
  const animate =
    active &&
    typeof ResizeObserver !== 'undefined' &&
    !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches

  // Streamdown may commit a block in a later React transition or worker pass.
  // Arm one reveal per append, then measure when the text actually reaches the DOM.
  const [waiting, setWaiting] = useState(false)
  const pending = useRef(false)
  useLayoutEffect(() => {
    pending.current = animate && contentLength > previousLength.current
    previousLength.current = contentLength
    setWaiting(pending.current)
  }, [animate, contentLength])

  useLayoutEffect(() => {
    const node = attachNode.current
    if (!animate || !node) return
    const measure = (reveal: boolean): void => {
      const height = node.getBoundingClientRect().height
      // A new block can arrive partway through the previous transition.
      // Carry over all unrevealed pixels, not just the newest block's height.
      const edge = node.parentElement!.getBoundingClientRect().height
      setSize((previous) => {
        if (height === previous.height) return previous
        // Highlighting and table layout can resize the same block more than once.
        // Retarget the running reveal without restarting the gradient at each commit.
        if ((!reveal && !previous.duration) || height <= edge) {
          return { height, maskHeight: 0, duration: 0 }
        }
        const start = previous.maskHeight ? previous.height - previous.maskHeight : edge
        return {
          height,
          maskHeight: height - start,
          duration: revealDuration(height - edge)
        }
      })
    }
    const commit = (): void => {
      measure(pending.current)
      pending.current = false
      setWaiting(false)
    }
    const changes = new MutationObserver(() => {
      if (pending.current) commit()
    })
    changes.observe(node, { subtree: true, childList: true, characterData: true })
    const resize = new ResizeObserver(() => measure(false))
    resize.observe(node)
    commit()
    return () => {
      changes.disconnect()
      resize.disconnect()
    }
  }, [animate])

  const maskHeight = animate ? size.maskHeight : 0
  const expanding = animate && size.duration > 0

  useLayoutEffect(() => {
    if (expanding)
      retimeHeightTransition(attachNode.current!.parentElement!, size.duration, remainingMs)
  }, [expanding, size, remainingMs])

  const busy = animate && (waiting || expanding || maskHeight > 0)
  useLayoutEffect(() => {
    if (!busy || !onRevealChange) return
    onRevealChange(true)
    return () => onRevealChange(false)
  }, [busy, onRevealChange])

  return {
    fade: expanding || waiting || phase === 'draining' ? undefined : phase,
    clearMask: () => setSize((previous) => ({ ...previous, maskHeight: 0 })),
    attachNode,
    height: animate ? size.height : undefined,
    maskHeight,
    transition: expanding ? `height ${size.duration}ms linear` : 'none',
    settle: () => setSize((previous) => ({ ...previous, duration: 0 }))
  }
}

export { useAnimatedPresentationHeight }

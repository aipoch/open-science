import { createContext, useContext, useLayoutEffect, useRef, useState, type RefObject } from 'react'

import type { RevealControl } from './use-smooth-streaming-content'

// Limit the moving edge in layout pixels, independently of token density and line wrapping.
const MAX_REVEAL_PX_PER_SECOND = 480
// Span adjacent commits (including short paragraphs) with ~29 frames at 60 Hz.
// Only taller reveals and accumulated travel need longer to respect the speed cap.
const BLOCK_REVEAL_MS = 480
const CATCH_UP_MS = 1500
const MASK_HOLD_MS = 240

export const RevealContext = createContext<RevealControl | null>(null)

type AnimatedPresentationHeight = {
  maskRef: RefObject<HTMLDivElement | null>
  attachNode: RefObject<HTMLDivElement | null>
  height: number | undefined
  maskHeight: number
  transition: string
  settle: () => void
}

const useAnimatedPresentationHeight = (
  active: boolean,
  contentLength: number
): AnimatedPresentationHeight => {
  const { phase = 'open', onRevealChange } = useContext(RevealContext) ?? {}
  const sourceOpen = phase === 'open'
  const maskRef = useRef<HTMLDivElement>(null)
  const deadline = useRef(0)
  const attachNode = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ height: 0, maskHeight: 0, duration: 0 })
  const previousLength = useRef(active ? 0 : contentLength)
  const animate =
    active &&
    typeof ResizeObserver !== 'undefined' &&
    !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches

  // Streamdown may commit a block in a later React transition or worker pass.
  // Arm one reveal per append, then measure when the text actually reaches the DOM.
  const pending = useRef(false)
  useLayoutEffect(() => {
    pending.current = animate && contentLength > previousLength.current
    previousLength.current = contentLength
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
          duration: Math.max(
            BLOCK_REVEAL_MS,
            Math.ceil(((height - edge) * 1000) / MAX_REVEAL_PX_PER_SECOND)
          )
        }
      })
    }
    const changes = new MutationObserver(() => {
      if (!pending.current) return
      pending.current = false
      measure(true)
    })
    changes.observe(node, { subtree: true, childList: true, characterData: true })
    // Reflow alone (fonts, width, media) must never hide already visible lines.
    const resize = new ResizeObserver(() => measure(false))
    resize.observe(node)
    measure(pending.current)
    return () => {
      changes.disconnect()
      resize.disconnect()
    }
  }, [animate])

  const maskHeight = animate ? size.maskHeight : 0
  const expanding = animate && size.duration > 0

  // Keep the same drain deadline across late Markdown reflows.
  useLayoutEffect(() => {
    if (!animate || sourceOpen) deadline.current = 0
    else deadline.current ||= performance.now() + CATCH_UP_MS
    if (!expanding) return

    const shell = attachNode.current!.parentElement!
    const transition = shell
      .getAnimations?.()
      .find(
        (animation) =>
          'transitionProperty' in animation && animation.transitionProperty === 'height'
      )
    if (!transition) return

    // A pending CSS transition normally starts on the next tick. Anchor it to
    // this frame so each retarget continues straight from the painted edge.
    if (transition.startTime === null && transition.timeline?.currentTime != null) {
      transition.startTime = transition.timeline.currentTime
    }
    if (!sourceOpen) {
      const remaining = Math.max(1, deadline.current - performance.now())
      const travel = size.duration - Number(transition.currentTime)
      transition.playbackRate = Math.max(1, travel / remaining)
    }
  }, [animate, sourceOpen, expanding, size])

  // A new block cancels both the quiet period and the fade. Only a settled
  // height can start the countdown, so long reveals never lose their mask.
  useLayoutEffect(() => {
    const mask = maskRef.current
    if (!mask || expanding || phase === 'draining') return
    const fade = mask.animate([{ opacity: 1 }, { opacity: 0 }], {
      delay: sourceOpen ? MASK_HOLD_MS : 0,
      duration: sourceOpen ? 100 : 50,
      fill: 'forwards'
    })
    fade.onfinish = () => setSize((previous) => ({ ...previous, maskHeight: 0 }))
    return () => fade.cancel()
  }, [contentLength, expanding, maskHeight, phase, sourceOpen])

  useLayoutEffect(() => {
    if (!expanding || !onRevealChange) return
    onRevealChange(true)
    return () => onRevealChange(false)
  }, [expanding, onRevealChange])
  return {
    maskRef,
    attachNode,
    height: animate ? size.height : undefined,
    maskHeight,
    transition: expanding ? `height ${size.duration}ms linear` : 'none',
    settle: () => setSize((previous) => ({ ...previous, duration: 0 }))
  }
}

export { useAnimatedPresentationHeight }

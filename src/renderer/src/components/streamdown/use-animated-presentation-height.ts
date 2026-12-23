import { useLayoutEffect, useRef, useState, type RefObject } from 'react'

import { REVEAL_DURATION_MS } from './message-presentation-blocks'

type AnimatedPresentationHeight = {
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
  const attachNode = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ height: 0, maskHeight: 0 })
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
      setSize((previous) =>
        height === previous.height
          ? previous
          : {
              height,
              maskHeight: reveal ? Math.max(0, height - previous.height) : 0
            }
      )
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
  return {
    attachNode,
    height: animate ? size.height : undefined,
    maskHeight,
    transition: maskHeight
      ? `height ${REVEAL_DURATION_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`
      : 'none',
    settle: () => setSize((previous) => ({ height: previous.height, maskHeight: 0 }))
  }
}

export { useAnimatedPresentationHeight }

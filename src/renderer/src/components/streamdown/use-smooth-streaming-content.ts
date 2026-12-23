import { useEffect, useEffectEvent, useRef, useState } from 'react'

import {
  createPresentationReader,
  MAX_PENDING,
  REVEAL_DURATION_MS
} from './message-presentation-blocks'

const BLOCK_INTERVAL_MS = 180

type SmoothStreamingContent = {
  content: string
  isPresenting: boolean
}

const useSmoothStreamingContent = (
  content: string,
  sourceOpen: boolean,
  animateOnMount = sourceOpen
): SmoothStreamingContent => {
  const [visible, setVisible] = useState(() => ({
    source: content,
    end: animateOnMount ? 0 : content.length,
    isPresenting: animateOnMount
  }))
  const [read] = useState(createPresentationReader)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const cancel = (): void => {
    clearTimeout(timer.current)
    timer.current = undefined
  }

  const finish = useEffectEvent(() => {
    cancel()
    setVisible({ source: content, end: content.length, isPresenting: false })
  })

  // Receiving a delta must never reset the next display deadline. The callback
  // samples the latest source, so no mutable queue or block-id deduplication is needed.
  const reveal = useEffectEvent(() => {
    timer.current = undefined
    const [end] = read(content, visible.end, sourceOpen)
    if (end !== undefined) setVisible({ source: content, end, isPresenting: true })
  })

  const pending = visible.end !== content.length || visible.source !== content
  const active = visible.isPresenting || pending
  // A replaced prefix or fast-forward must be visible in this commit, before
  // the parent layout effect decides whether to release the next transcript row.
  const immediate =
    active &&
    ((!sourceOpen && !visible.isPresenting) ||
      !content.startsWith(visible.source) ||
      globalThis.document?.visibilityState === 'hidden' ||
      globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ||
      (!sourceOpen && pending && read(content, visible.end, false).length > MAX_PENDING))
  if (immediate) setVisible({ source: content, end: content.length, isPresenting: false })

  useEffect(() => {
    if (!pending) {
      cancel()
      return
    }
    if (timer.current === undefined) timer.current = setTimeout(reveal, BLOCK_INTERVAL_MS)
  }, [content, pending, visible, sourceOpen])

  useEffect(() => {
    if (pending || sourceOpen || !active) return
    // Keep the final reveal mounted until its height transition has settled.
    const release = setTimeout(finish, REVEAL_DURATION_MS)
    return () => clearTimeout(release)
  }, [active, pending, sourceOpen])

  useEffect(() => {
    if (!active) return
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'hidden') finish()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [active])
  useEffect(() => cancel, [])
  return { content: visible.source.slice(0, visible.end), isPresenting: active }
}

export { useSmoothStreamingContent }

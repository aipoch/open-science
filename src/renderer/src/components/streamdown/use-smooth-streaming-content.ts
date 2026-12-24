import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'

import { createPresentationReader, MAX_PENDING } from './message-presentation-blocks'
import { getUnclosedTrailingFence } from './unclosed-trailing-fence'

const BLOCK_INTERVAL_MS = 140
const SENTENCE_PAUSE_MS = 800

export type RevealControl = {
  phase: 'open' | 'draining' | 'closed'
  onRevealChange: (expanding: boolean) => void
}

type SmoothStreamingContent = {
  content: string
  isPresenting: boolean
  reveal: RevealControl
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
  const [expanding, onRevealChange] = useState(false)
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
  const phase = sourceOpen ? 'open' : pending ? 'draining' : 'closed'
  const revealControl = useMemo<RevealControl>(() => ({ phase, onRevealChange }), [phase])
  // Corrections and accessibility bypasses must be visible in the same commit.
  const immediate =
    active &&
    ((!sourceOpen && !visible.isPresenting) ||
      !content.startsWith(visible.source) ||
      globalThis.document?.visibilityState === 'hidden' ||
      globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  if (immediate) {
    setVisible({ source: content, end: content.length, isPresenting: false })
  } else if (!sourceOpen && pending && read(content, visible.end, false).length > MAX_PENDING) {
    // Coalesce the backlog into one Markdown update, keeping the height cap in force.
    setVisible({ source: content, end: content.length, isPresenting: true })
  }

  useEffect(() => {
    if (!pending) {
      cancel()
      return
    }
    if (timer.current === undefined) timer.current = setTimeout(reveal, BLOCK_INTERVAL_MS)
  }, [content, pending, visible, sourceOpen])

  // An agent can pause before calling a tool without sending a paragraph break.
  // Keep the turn active while showing the sentence above Thinking.
  useEffect(() => {
    if (!sourceOpen || !pending || !/[。！？.!?][ \t]*$/u.test(content)) return
    const pause = setTimeout(() => {
      if (!getUnclosedTrailingFence(content)) {
        setVisible({ source: content, end: content.length, isPresenting: true })
      }
    }, SENTENCE_PAUSE_MS)
    return () => clearTimeout(pause)
  }, [sourceOpen, pending, content, visible.end])

  // Bound the entire drain, even if a renderer drops transitionend or commits late.
  // Updates to the final Markdown must not restart this deadline.
  useEffect(() => {
    if (sourceOpen || !active) return
    const limit = setTimeout(finish, 1750)
    return () => clearTimeout(limit)
  }, [active, sourceOpen])

  useEffect(() => {
    if (pending || sourceOpen || !active || expanding) return
    // Allow the async Markdown commit to start a reveal before releasing the row.
    const release = setTimeout(finish, BLOCK_INTERVAL_MS)
    return () => clearTimeout(release)
  }, [active, pending, sourceOpen, expanding])

  useEffect(() => {
    if (!active) return
    const motion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')
    const onVisibilityChange = (): void => {
      if (document.visibilityState === 'hidden' || motion?.matches) finish()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    motion?.addEventListener('change', onVisibilityChange)
    return () => {
      motion?.removeEventListener('change', onVisibilityChange)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [active])
  useEffect(() => cancel, [])
  return {
    content: visible.source.slice(0, visible.end),
    isPresenting: active,
    reveal: revealControl
  }
}

export { useSmoothStreamingContent }

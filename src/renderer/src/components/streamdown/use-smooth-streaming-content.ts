import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'

import { createPresentationReader, hasOpenFence, MAX_PENDING } from './message-presentation-blocks'

const BLOCK_INTERVAL_MS = 140
const IDLE_FLUSH_MS = 650
const DRAIN_MS = 1600

export type RevealControl = {
  phase: 'open' | 'draining' | 'closed'
  remainingMs?: () => number
  onRevealChange: (busy: boolean) => void
}

type SmoothStreamingContent = {
  content: string
  isAnimating: boolean
  reveal: RevealControl
}

// A durable close can trail the last delta. Count that quiet time once, while
// leaving room for one last reveal even after a prolonged provider pause.
const createDrainClock = (): { markInput: () => void; remainingMs: () => number } => {
  let lastInput: number | undefined
  let deadline: number | undefined
  return {
    markInput() {
      lastInput = performance.now()
      deadline = undefined
    },
    remainingMs() {
      const now = performance.now()
      deadline ??= Math.max((lastInput ?? now) + DRAIN_MS, now + 600)
      return Math.max(0, deadline - now)
    }
  }
}

const useSmoothStreamingContent = (
  content: string,
  sourceOpen: boolean,
  animateOnMount = sourceOpen
): SmoothStreamingContent => {
  const [visible, setVisible] = useState(() => ({
    source: content,
    end: animateOnMount ? 0 : content.length,
    isAnimating: animateOnMount
  }))
  const [busy, onRevealChange] = useState(false)
  const [read] = useState(createPresentationReader)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const cancel = (): void => {
    clearTimeout(timer.current)
    timer.current = undefined
  }

  const finish = useEffectEvent(() => {
    cancel()
    setVisible({ source: content, end: content.length, isAnimating: false })
  })

  // Receiving a delta must never reset the next display deadline. The callback
  // samples the latest source, so no mutable queue or block-id deduplication is needed.
  const reveal = useEffectEvent(() => {
    timer.current = undefined
    const [end] = read(content, visible.end, sourceOpen)
    if (end !== undefined) setVisible({ source: content, end, isAnimating: true })
  })

  const pending = visible.end !== content.length || visible.source !== content
  const active = visible.isAnimating || pending
  const phase = sourceOpen ? 'open' : pending ? 'draining' : 'closed'
  const [clock] = useState(createDrainClock)
  useEffect(() => {
    if (sourceOpen) clock.markInput()
  }, [clock, content, sourceOpen])
  const remainingMs = !sourceOpen && active ? clock.remainingMs : undefined
  const revealControl = useMemo<RevealControl>(
    () => ({ phase, remainingMs, onRevealChange }),
    [phase, remainingMs]
  )
  // Corrections and accessibility bypasses must be visible in the same commit.
  const immediate =
    active &&
    ((!sourceOpen && !visible.isAnimating) ||
      !content.startsWith(visible.source) ||
      globalThis.document?.visibilityState === 'hidden' ||
      globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  if (immediate) {
    setVisible({ source: content, end: content.length, isAnimating: false })
  } else if (!sourceOpen && pending && read(content, visible.end, false).length > MAX_PENDING) {
    // Coalesce the backlog into one Markdown update, keeping the height cap in force.
    setVisible({ source: content, end: content.length, isAnimating: true })
  }

  useEffect(() => {
    if (!pending) {
      cancel()
      return
    }
    if (timer.current === undefined) timer.current = setTimeout(reveal, BLOCK_INTERVAL_MS)
  }, [content, pending, visible, sourceOpen])

  // A quiet provider may be waiting for a tool with no punctuation or separator.
  useEffect(() => {
    if (!sourceOpen || !pending) return
    const pause = setTimeout(() => {
      if (!hasOpenFence(content)) {
        setVisible({ source: content, end: content.length, isAnimating: true })
      }
    }, IDLE_FLUSH_MS)
    return () => clearTimeout(pause)
  }, [sourceOpen, pending, content, visible.end])

  // One deadline covers pending text, late DOM commits and lost transition events.
  useEffect(() => {
    if (!remainingMs) return
    const limit = setTimeout(finish, remainingMs())
    return () => clearTimeout(limit)
  }, [remainingMs])

  useEffect(() => {
    if (pending || sourceOpen || !active || busy) return
    // Let the child's layout effect claim the reveal in the same paint.
    const frame = requestAnimationFrame(finish)
    return () => cancelAnimationFrame(frame)
  }, [active, pending, sourceOpen, busy])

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
    isAnimating: active,
    reveal: revealControl
  }
}

export { useSmoothStreamingContent }

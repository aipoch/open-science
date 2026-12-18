import { STREAMDOWN_MERMAID_BLOCK_SELECTOR } from './dom-selectors'
import { subscribeStreamdownMutations } from './mermaid-source-registry'

const AGENT_MARKDOWN_ROOT_SELECTOR = '.agent-markdown-root'
const MERMAID_BLOCK_SELECTOR = STREAMDOWN_MERMAID_BLOCK_SELECTOR
const HEIGHT_TRANSITION_MS = 180
const HEIGHT_TRANSITION_EASING = 'cubic-bezier(0.4, 0, 0.2, 1)'
const MIN_HEIGHT_DELTA_PX = 2

type MermaidBlockState = {
  contentHeight: number | null
  animating: boolean
  targetHeight: number
  timer: number | null
}

// Streamdown lazily renders a mermaid diagram when its placeholder scrolls near the viewport and
// then swaps the 200px placeholder for the real SVG in a single commit. Reserving the rendered
// height up front is impossible, so the next best thing is to animate the block between the two
// heights instead of letting the surrounding transcript jump.
const installMermaidHeightAnimation = (): (() => void) => {
  if (typeof ResizeObserver !== 'function') return () => {}

  const states = new WeakMap<HTMLElement, MermaidBlockState>()
  const observedBlocks = new Set<HTMLElement>()

  const prefersReducedMotion = (): boolean =>
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true

  const finishAnimation = (block: HTMLElement, state: MermaidBlockState): void => {
    state.animating = false
    if (state.timer !== null) {
      window.clearTimeout(state.timer)
      state.timer = null
    }
    block.style.transition = ''
    block.style.height = ''
    block.style.overflow = ''

    // The diagram may have changed again mid-animation (streaming retries, window resize). The
    // transition pinned the block at its old target, so re-measure now that height is auto and
    // chain into a follow-up animation instead of snapping.
    const settledHeight = block.offsetHeight
    if (Math.abs(settledHeight - state.targetHeight) >= MIN_HEIGHT_DELTA_PX) {
      startAnimation(block, state, state.targetHeight, settledHeight)
    }
    state.contentHeight = settledHeight
  }

  const startAnimation = (
    block: HTMLElement,
    state: MermaidBlockState,
    from: number,
    to: number
  ): void => {
    if (state.timer !== null) window.clearTimeout(state.timer)
    state.animating = true
    state.targetHeight = to

    block.style.overflow = 'hidden'
    block.style.transition = 'none'
    block.style.height = `${from}px`
    // Flush layout so the transition below starts from `from` instead of the auto height.
    void block.offsetHeight
    block.style.transition = `height ${HEIGHT_TRANSITION_MS}ms ${HEIGHT_TRANSITION_EASING}`
    block.style.height = `${to}px`

    // A timer is used instead of transitionend: jsdom never fires it, and an interrupted
    // transition (transitioncancel) must still restore the auto height.
    state.timer = window.setTimeout(() => finishAnimation(block, state), HEIGHT_TRANSITION_MS + 50)
  }

  const resizeObserver = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const block = entry.target
      if (!(block instanceof HTMLElement)) continue
      const state = states.get(block)
      if (!state) continue
      // While the transition runs the block reports every intermediate height; the settled
      // height is re-measured when the animation finishes.
      if (state.animating) continue

      const next = block.offsetHeight
      const previous = state.contentHeight
      state.contentHeight = next
      if (previous === null || Math.abs(next - previous) < MIN_HEIGHT_DELTA_PX) continue
      if (prefersReducedMotion()) continue

      startAnimation(block, state, previous, next)
    }
  })

  const trackBlock = (block: HTMLElement): void => {
    if (observedBlocks.has(block)) return
    observedBlocks.add(block)
    states.set(block, { contentHeight: null, animating: false, targetHeight: 0, timer: null })
    resizeObserver.observe(block)
  }

  const releaseBlock = (block: HTMLElement): void => {
    if (!observedBlocks.delete(block)) return
    const state = states.get(block)
    if (state?.animating) {
      if (state.timer !== null) window.clearTimeout(state.timer)
      block.style.transition = ''
      block.style.height = ''
      block.style.overflow = ''
    }
    resizeObserver.unobserve(block)
  }

  const initial = document.querySelectorAll<HTMLElement>(
    `${AGENT_MARKDOWN_ROOT_SELECTOR} ${MERMAID_BLOCK_SELECTOR}`
  )
  initial.forEach(trackBlock)

  const unsubscribe = subscribeStreamdownMutations({
    wantsMermaidAdditions: true,
    wantsMermaidRemovals: true,
    onBatch: ({ addedMermaidBlocks, removedMermaidBlocks }) => {
      addedMermaidBlocks.forEach(trackBlock)
      // A move can report both removal and insertion. Keep the measured height while
      // the block still belongs to Markdown, regardless of observer delivery order.
      for (const block of removedMermaidBlocks) {
        if (!block.isConnected || !block.closest(AGENT_MARKDOWN_ROOT_SELECTOR)) releaseBlock(block)
      }
    },
    onRootRemoved: (root) => {
      if (observedBlocks.size === 0) return
      for (const block of [...observedBlocks]) {
        if (!block.isConnected || root.contains(block)) {
          releaseBlock(block)
        }
      }
    }
  })

  return () => {
    unsubscribe()
    for (const block of [...observedBlocks]) releaseBlock(block)
    resizeObserver.disconnect()
  }
}

export { installMermaidHeightAnimation }

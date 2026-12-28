// Runs syntax-highlight requests one at a time while the page is idle and not scrolling. Shiki
// tokenizes synchronously on the main thread (tens of ms for a long cell), so starting it while
// virtualized rows mount during a fling drops frames. Rows that scroll away before their turn
// cancel their request and never pay for highlighting.

type Task = () => void
type IdleDeadlineLike = { timeRemaining: () => number }

const SCROLL_QUIET_MS = 150

const queue = new Set<Task>()
let lastScrollAt = Number.NEGATIVE_INFINITY
let scheduled = false
let listening = false

const requestIdle = (callback: (deadline: IdleDeadlineLike) => void): void => {
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(callback, { timeout: 1000 })
  } else {
    window.setTimeout(() => callback({ timeRemaining: () => 50 }), 1)
  }
}

const schedule = (): void => {
  if (scheduled || queue.size === 0) return
  scheduled = true
  requestIdle(run)
}

const run = (): void => {
  scheduled = false
  const quietFor = performance.now() - lastScrollAt
  if (quietFor < SCROLL_QUIET_MS) {
    window.setTimeout(schedule, SCROLL_QUIET_MS - quietFor)
    return
  }
  const [task] = queue
  if (task) {
    queue.delete(task)
    task()
  }
  schedule()
}

const noteScroll = (): void => {
  lastScrollAt = performance.now()
}

export const scheduleIdleHighlight = (task: Task): (() => void) => {
  if (!listening) {
    // Scroll does not bubble; capture sees every scroller in the document.
    document.addEventListener('scroll', noteScroll, { capture: true, passive: true })
    listening = true
  }
  queue.add(task)
  schedule()
  return () => {
    queue.delete(task)
  }
}

// Remembers recently highlighted sources so a remounted row asks the (cached) highlighter
// immediately instead of flashing plain text again.
const HIGHLIGHTED_KEYS_LIMIT = 500
const highlightedKeys = new Set<string>()

export const wasHighlighted = (key: string): boolean => highlightedKeys.has(key)

export const markHighlighted = (key: string): void => {
  highlightedKeys.delete(key)
  highlightedKeys.add(key)
  if (highlightedKeys.size > HIGHLIGHTED_KEYS_LIMIT) {
    const [oldest] = highlightedKeys
    highlightedKeys.delete(oldest)
  }
}

import { GLOBAL_OBSERVER_SKIP_ATTRIBUTE } from '@/lib/global-observer-skip'

import { STREAMDOWN_MERMAID_BLOCK_SELECTOR } from './dom-selectors'

// Streamdown never puts the mermaid fence's source text into the DOM — it lives only in React
// props. The view toggle needs it at the DOM layer, so the mermaid plugin wrapper in
// mermaid-runtime.ts records every rendered chart here, keyed by the render id that is also
// stamped onto the SVG as MERMAID_RENDER_ID_ATTRIBUTE.

const MAX_REMEMBERED_SOURCES = 100

const MERMAID_RENDER_ID_ATTRIBUTE = 'data-mermaid-render-id'

const sourcesByRenderId = new Map<string, string>()

const rememberMermaidSource = (renderId: string, source: string): void => {
  sourcesByRenderId.delete(renderId)
  sourcesByRenderId.set(renderId, source)
  while (sourcesByRenderId.size > MAX_REMEMBERED_SOURCES) {
    const oldest = sourcesByRenderId.keys().next().value
    if (oldest === undefined) break
    sourcesByRenderId.delete(oldest)
  }
}

const getMermaidSource = (renderId: string): string | undefined => sourcesByRenderId.get(renderId)

export { MERMAID_RENDER_ID_ATTRIBUTE, getMermaidSource, rememberMermaidSource }

const AGENT_MARKDOWN_ROOT_CLASS = 'agent-markdown-root'
const AGENT_MARKDOWN_ROOT_SELECTOR = `.${AGENT_MARKDOWN_ROOT_CLASS}`
const CODE_BLOCK_ACTIONS_VALUE = 'code-block-actions'
const CODE_BLOCK_BODY_VALUE = 'code-block-body'
const MERMAID_BLOCK_VALUE = 'mermaid-block'
const CODE_BLOCK_ACTIONS_UNBADGED_SELECTOR = `[data-streamdown="${CODE_BLOCK_ACTIONS_VALUE}"]:not([data-lang-badge])`
const DATA_STREAMDOWN_ATTRIBUTE = 'data-streamdown'
const DATA_LANG_BADGE_ATTRIBUTE = 'data-lang-badge'

export type StreamdownMutationBatch = {
  codeBlockActions: ReadonlySet<HTMLElement>
  addedMermaidBlocks: ReadonlySet<HTMLElement>
  removedMermaidBlocks: ReadonlySet<HTMLElement>
  touchedMermaidBlocks: ReadonlySet<HTMLElement>
}

export type StreamdownMutationSubscriber = {
  onBatch: (batch: StreamdownMutationBatch) => void
  onRootRemoved?: (root: HTMLElement) => void
  wantsCodeBlockActions?: boolean
  wantsMermaidAdditions?: boolean
  wantsMermaidRemovals?: boolean
  wantsMermaidTouches?: boolean
}

type TargetClassification = {
  skipped: boolean
  codeBlockActions: HTMLElement | null
  mermaidBlock: HTMLElement | null
  inCodeBlockBody: boolean
}

const registeredRoots = new Set<HTMLElement>()
const rootObservers = new Map<HTMLElement, MutationObserver>()
const subscribers = new Set<StreamdownMutationSubscriber>()
let bodyObserver: MutationObserver | null = null

const hasAnyFlag = (): {
  codeActions: boolean
  mermaidAddOrTouch: boolean
  mermaidRemovals: boolean
  addedDescendantSelector: string | null
} => {
  let codeActions = false
  let mermaidAddOrTouch = false
  let mermaidRemovals = false
  for (const subscriber of subscribers) {
    if (subscriber.wantsCodeBlockActions) codeActions = true
    if (subscriber.wantsMermaidAdditions || subscriber.wantsMermaidTouches) mermaidAddOrTouch = true
    if (subscriber.wantsMermaidRemovals) mermaidRemovals = true
  }
  const addedDescendantSelector =
    codeActions && mermaidAddOrTouch
      ? `${CODE_BLOCK_ACTIONS_UNBADGED_SELECTOR}, ${STREAMDOWN_MERMAID_BLOCK_SELECTOR}`
      : codeActions
        ? CODE_BLOCK_ACTIONS_UNBADGED_SELECTOR
        : mermaidAddOrTouch
          ? STREAMDOWN_MERMAID_BLOCK_SELECTOR
          : null

  return { codeActions, mermaidAddOrTouch, mermaidRemovals, addedDescendantSelector }
}

const classifyTarget = (
  target: Node,
  root: HTMLElement,
  cache: Map<Element, TargetClassification>
): TargetClassification => {
  const start = target instanceof Element ? target : target.parentElement
  if (!start) {
    return { skipped: false, codeBlockActions: null, mermaidBlock: null, inCodeBlockBody: false }
  }

  const chain: Element[] = []
  let base: TargetClassification = {
    skipped: false,
    codeBlockActions: null,
    mermaidBlock: null,
    inCodeBlockBody: false
  }

  for (let current: Element | null = start; current; current = current.parentElement) {
    const cached = cache.get(current)
    if (cached) {
      base = cached
      break
    }
    chain.push(current)
    if (current === root) break
  }

  for (let index = chain.length - 1; index >= 0; index -= 1) {
    const current = chain[index]
    const sd = current.getAttribute(DATA_STREAMDOWN_ATTRIBUTE)
    base = {
      skipped: base.skipped || current.hasAttribute(GLOBAL_OBSERVER_SKIP_ATTRIBUTE),
      codeBlockActions:
        base.codeBlockActions ??
        (sd === CODE_BLOCK_ACTIONS_VALUE && current instanceof HTMLElement ? current : null),
      mermaidBlock:
        base.mermaidBlock ??
        (sd === MERMAID_BLOCK_VALUE && current instanceof HTMLElement ? current : null),
      inCodeBlockBody: base.inCodeBlockBody || sd === CODE_BLOCK_BODY_VALUE
    }
    cache.set(current, base)
  }

  return base
}

const notifyBatch = (batch: StreamdownMutationBatch): void => {
  if (
    batch.codeBlockActions.size === 0 &&
    batch.addedMermaidBlocks.size === 0 &&
    batch.removedMermaidBlocks.size === 0 &&
    batch.touchedMermaidBlocks.size === 0
  ) {
    return
  }

  for (const subscriber of [...subscribers]) {
    const matches =
      (subscriber.wantsCodeBlockActions && batch.codeBlockActions.size > 0) ||
      (subscriber.wantsMermaidAdditions && batch.addedMermaidBlocks.size > 0) ||
      (subscriber.wantsMermaidRemovals && batch.removedMermaidBlocks.size > 0) ||
      (subscriber.wantsMermaidTouches && batch.touchedMermaidBlocks.size > 0)
    if (matches) subscriber.onBatch(batch)
  }
}

const collectAddedFromElement = (
  element: HTMLElement,
  flags: ReturnType<typeof hasAnyFlag>,
  codeBlockActions: Set<HTMLElement>,
  addedMermaidBlocks: Set<HTMLElement>,
  touchedMermaidBlocks: Set<HTMLElement>
): void => {
  if (element.hasAttribute(GLOBAL_OBSERVER_SKIP_ATTRIBUTE)) return

  const sd = element.getAttribute(DATA_STREAMDOWN_ATTRIBUTE)
  if (
    flags.codeActions &&
    sd === CODE_BLOCK_ACTIONS_VALUE &&
    !element.hasAttribute(DATA_LANG_BADGE_ATTRIBUTE)
  ) {
    codeBlockActions.add(element)
  }
  if (flags.mermaidAddOrTouch && sd === MERMAID_BLOCK_VALUE) {
    addedMermaidBlocks.add(element)
    touchedMermaidBlocks.add(element)
  }

  if (element.firstElementChild === null || !flags.addedDescendantSelector) return

  for (const match of element.querySelectorAll<HTMLElement>(flags.addedDescendantSelector)) {
    if (match.closest(`[${GLOBAL_OBSERVER_SKIP_ATTRIBUTE}]`)) continue
    const matchSd = match.getAttribute(DATA_STREAMDOWN_ATTRIBUTE)
    if (matchSd === CODE_BLOCK_ACTIONS_VALUE) {
      codeBlockActions.add(match)
    } else if (matchSd === MERMAID_BLOCK_VALUE) {
      addedMermaidBlocks.add(match)
      touchedMermaidBlocks.add(match)
    }
  }
}

const collectRemovedFromElement = (
  element: HTMLElement,
  removedMermaidBlocks: Set<HTMLElement>
): void => {
  if (element.hasAttribute(GLOBAL_OBSERVER_SKIP_ATTRIBUTE)) return

  if (element.getAttribute(DATA_STREAMDOWN_ATTRIBUTE) === MERMAID_BLOCK_VALUE) {
    removedMermaidBlocks.add(element)
  }
  if (element.firstElementChild === null) return

  for (const match of element.querySelectorAll<HTMLElement>(STREAMDOWN_MERMAID_BLOCK_SELECTOR)) {
    if (!match.closest(`[${GLOBAL_OBSERVER_SKIP_ATTRIBUTE}]`)) {
      removedMermaidBlocks.add(match)
    }
  }
}

const dispatchRootMutations = (root: HTMLElement, mutations: MutationRecord[]): void => {
  if (!root.isConnected || !root.classList.contains(AGENT_MARKDOWN_ROOT_CLASS)) return
  if (subscribers.size === 0) return
  if (root.closest(`[${GLOBAL_OBSERVER_SKIP_ATTRIBUTE}]`) !== null) return

  const flags = hasAnyFlag()
  const codeBlockActions = new Set<HTMLElement>()
  const addedMermaidBlocks = new Set<HTMLElement>()
  const removedMermaidBlocks = new Set<HTMLElement>()
  const touchedMermaidBlocks = new Set<HTMLElement>()
  const cache = new Map<Element, TargetClassification>()

  for (const mutation of mutations) {
    const ctx = classifyTarget(mutation.target, root, cache)
    if (ctx.skipped) continue

    if (
      flags.codeActions &&
      ctx.codeBlockActions &&
      !ctx.codeBlockActions.hasAttribute(DATA_LANG_BADGE_ATTRIBUTE)
    ) {
      codeBlockActions.add(ctx.codeBlockActions)
    }
    if (flags.mermaidAddOrTouch && ctx.mermaidBlock) {
      touchedMermaidBlocks.add(ctx.mermaidBlock)
    }
    if (ctx.inCodeBlockBody || ctx.codeBlockActions) continue

    if (flags.addedDescendantSelector) {
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE || !(node instanceof HTMLElement)) continue
        collectAddedFromElement(
          node,
          flags,
          codeBlockActions,
          addedMermaidBlocks,
          touchedMermaidBlocks
        )
      }
    }

    if (flags.mermaidRemovals) {
      for (const node of mutation.removedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE || !(node instanceof HTMLElement)) continue
        collectRemovedFromElement(node, removedMermaidBlocks)
      }
    }
  }

  notifyBatch({
    codeBlockActions,
    addedMermaidBlocks,
    removedMermaidBlocks,
    touchedMermaidBlocks
  })
}

const scanRoot = (root: HTMLElement): void => {
  if (!root.isConnected || !root.classList.contains(AGENT_MARKDOWN_ROOT_CLASS)) return
  if (subscribers.size === 0 || root.firstElementChild === null) return
  if (root.closest(`[${GLOBAL_OBSERVER_SKIP_ATTRIBUTE}]`) !== null) return

  const flags = hasAnyFlag()
  if (!flags.addedDescendantSelector) return

  const codeBlockActions = new Set<HTMLElement>()
  const addedMermaidBlocks = new Set<HTMLElement>()
  const touchedMermaidBlocks = new Set<HTMLElement>()

  collectAddedFromElement(root, flags, codeBlockActions, addedMermaidBlocks, touchedMermaidBlocks)

  notifyBatch({
    codeBlockActions,
    addedMermaidBlocks,
    removedMermaidBlocks: new Set<HTMLElement>(),
    touchedMermaidBlocks
  })
}

const attachRootObserver = (root: HTMLElement, scanOnAttach: boolean): void => {
  if (rootObservers.has(root) || !root.classList.contains(AGENT_MARKDOWN_ROOT_CLASS)) return
  if (!root.isConnected && !registeredRoots.has(root)) return

  const observer = new MutationObserver((mutations) => {
    dispatchRootMutations(root, mutations)
  })
  observer.observe(root, { childList: true, subtree: true })
  rootObservers.set(root, observer)

  // PaneContentHost attaches the portal in its parent layout effect. Observe immediately
  // and scan existing children after that commit, unless this registration was released.
  if (!root.isConnected) {
    queueMicrotask(() => {
      if (rootObservers.get(root) === observer) scanRoot(root)
    })
  } else if (scanOnAttach) {
    scanRoot(root)
  }
}

const detachRootObserver = (root: HTMLElement): void => {
  const observer = rootObservers.get(root)
  if (!observer) return
  observer.disconnect()
  rootObservers.delete(root)
  for (const subscriber of [...subscribers]) {
    subscriber.onRootRemoved?.(root)
  }
}

const handleBodyNodeAdded = (node: Node): void => {
  if (!(node instanceof HTMLElement) || node.id === 'root') return
  if (node.classList.contains(AGENT_MARKDOWN_ROOT_CLASS)) {
    attachRootObserver(node, true)
    return
  }
  if (node.firstElementChild === null) return
  for (const root of node.getElementsByClassName(AGENT_MARKDOWN_ROOT_CLASS)) {
    if (root instanceof HTMLElement) attachRootObserver(root, true)
  }
}

const startObservers = (): void => {
  for (const root of registeredRoots) {
    attachRootObserver(root, false)
  }
  if (typeof document !== 'undefined') {
    for (const root of document.querySelectorAll<HTMLElement>(AGENT_MARKDOWN_ROOT_SELECTOR)) {
      attachRootObserver(root, false)
    }
    if (!bodyObserver && document.body) {
      bodyObserver = new MutationObserver((mutations) => {
        let hadRemovals = false
        for (const mutation of mutations) {
          for (const node of mutation.addedNodes) {
            handleBodyNodeAdded(node)
          }
          for (const node of mutation.removedNodes) {
            if (node instanceof HTMLElement && rootObservers.has(node)) {
              detachRootObserver(node)
            } else if (node instanceof Element) {
              hadRemovals = true
            }
          }
        }
        if (hadRemovals) {
          for (const root of [...rootObservers.keys()]) {
            if (!root.isConnected && !registeredRoots.has(root)) detachRootObserver(root)
          }
        }
      })
      bodyObserver.observe(document.body, { childList: true })
    }
  }
}

const stopObservers = (): void => {
  bodyObserver?.disconnect()
  bodyObserver = null
  for (const observer of rootObservers.values()) {
    observer.disconnect()
  }
  rootObservers.clear()
}

export const registerAgentMarkdownRoot = (root: HTMLElement): (() => void) => {
  registeredRoots.add(root)
  if (subscribers.size > 0) {
    attachRootObserver(root, true)
  }
  return () => {
    registeredRoots.delete(root)
    detachRootObserver(root)
  }
}

export const subscribeStreamdownMutations = (
  subscriber: StreamdownMutationSubscriber
): (() => void) => {
  subscribers.add(subscriber)
  if (subscribers.size === 1) {
    startObservers()
  }
  let active = true
  return () => {
    if (!active) return
    active = false
    subscribers.delete(subscriber)
    if (subscribers.size === 0) {
      stopObservers()
    }
  }
}

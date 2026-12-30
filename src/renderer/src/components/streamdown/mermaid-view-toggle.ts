import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { loaded, preloadSourceEditor } from '../source-editor/source-loader'
import { sourceTokenRanges } from '../source-editor/source-tokens'
import type {
  SourceEditor as SourceEditorComponent,
  SourceToken
} from '../source-editor/SourceEditor'
import { i18next } from '@/i18n'

import { highlightMermaidSource } from './mermaid-source-highlight'
import {
  getMermaidSource,
  MERMAID_RENDER_ID_ATTRIBUTE,
  subscribeStreamdownMutations
} from './mermaid-source-registry'

const MERMAID_BLOCK_SELECTOR = '[data-streamdown="mermaid-block"]'

const TOGGLE_ATTRIBUTE = 'data-mermaid-view-toggle'
const DECORATED_ATTRIBUTE = 'data-view-toggle-decorated'
const VIEW_ATTRIBUTE = 'data-mermaid-view'
const SOURCE_VIEW_ATTRIBUTE = 'data-mermaid-source-view'

const BUTTON_CLASS =
  'cursor-pointer p-1 text-muted-foreground transition-all hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50'

// Bidirectional arrows: the button switches between the rendered diagram and its source.
const TOGGLE_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3 4 7l4 4"/><path d="M4 7h16"/><path d="m16 21 4-4-4-4"/><path d="M20 17H4"/></svg>'

const readers = new Map<HTMLElement, Root>()
const documentIds = new WeakMap<HTMLElement, string>()
let nextMermaidDocumentId = 1

const documentIdFor = (container: HTMLElement): string => {
  const existing = documentIds.get(container)
  if (existing) return existing
  const created = `mermaid-${nextMermaidDocumentId++}`
  documentIds.set(container, created)
  return created
}

const release = (container: HTMLElement): void => {
  readers.get(container)?.unmount()
  readers.delete(container)
  sourceByContainer.delete(container)
}

const sourceByContainer = new WeakMap<HTMLElement, string>()

const getDiagramBody = (block: HTMLElement): HTMLElement | null => {
  const last = block.lastElementChild
  return last instanceof HTMLElement ? last : null
}

const currentSource = (block: HTMLElement): string | undefined => {
  const renderId = block
    .querySelector(`svg[${MERMAID_RENDER_ID_ATTRIBUTE}]`)
    ?.getAttribute(MERMAID_RENDER_ID_ATTRIBUTE)
  return renderId ? getMermaidSource(renderId) : undefined
}

const syncButton = (button: HTMLButtonElement, block: HTMLElement): void => {
  const showingSource = block.getAttribute(VIEW_ATTRIBUTE) === 'source'
  const disabled = !showingSource && currentSource(block) === undefined
  // syncButton runs inside the MutationObserver callback. Rewriting innerHTML always replaces
  // the child nodes — even with identical markup — which queues another delivery and loops
  // forever on the main thread. Only touch the DOM when something actually changed.
  const stateKey = `${showingSource ? 'source' : 'diagram'}:${disabled ? 'off' : 'on'}:${i18next.language}`
  if (button.dataset.toggleState === stateKey) return
  button.dataset.toggleState = stateKey

  button.innerHTML = TOGGLE_ICON
  const label = i18next.t(showingSource ? 'View diagram' : 'View source')
  button.title = label
  button.setAttribute('aria-label', label)
  button.setAttribute('aria-pressed', String(showingSource))
  button.disabled = disabled
}

const renderPlainFallback = (container: HTMLElement, source: string): void => {
  if (readers.has(container)) return
  let pre = container.querySelector<HTMLPreElement>(':scope > pre')
  if (!pre) {
    pre = document.createElement('pre')
    pre.className =
      'm-0 max-h-64 overflow-auto whitespace-pre-wrap break-words bg-transparent p-2.5 font-mono text-xs text-sd-ink'
    container.replaceChildren(pre)
  }
  pre.textContent = source
}

// Render Mermaid source through the shared CodeMirror reader, falling back to a plain
// <pre> only while the editor chunk is loading or if it fails to load.
const setSourceViewContent = (container: HTMLElement, source: string): void => {
  sourceByContainer.set(container, source)
  const documentId = documentIdFor(container)
  let tokens: SourceToken[] | undefined
  let render: (() => void) | undefined

  const mountEditor = (Editor: typeof SourceEditorComponent): void => {
    if (!container.isConnected || sourceByContainer.get(container) !== source) return
    const existing = readers.get(container)
    if (!existing) container.replaceChildren()
    const root = existing ?? createRoot(container)
    readers.set(container, root)
    render = () =>
      root.render(
        createElement(Editor, {
          documentId,
          readOnly: true,
          value: source,
          contentAttributes: { 'aria-label': i18next.t('Source') },
          tokens,
          className: 'h-64 rounded-none bg-transparent text-xs'
        })
      )
    render()
  }

  if (loaded) {
    mountEditor(loaded)
  } else {
    renderPlainFallback(container, source)
    void preloadSourceEditor()
      .then(mountEditor)
      .catch(() => {
        if (container.isConnected && sourceByContainer.get(container) === source) {
          renderPlainFallback(container, source)
        }
      })
  }

  highlightMermaidSource(source, (highlight) => {
    if (!container.isConnected || sourceByContainer.get(container) !== source) return
    tokens = sourceTokenRanges(source, highlight.tokens)
    render?.()
  })
}

const showSource = (block: HTMLElement): void => {
  if (block.getAttribute(VIEW_ATTRIBUTE) === 'source') return
  const body = getDiagramBody(block)
  const source = currentSource(block)
  if (!body || source === undefined) return

  const container = document.createElement('div')
  container.setAttribute(SOURCE_VIEW_ATTRIBUTE, '')
  container.dataset.language = 'mermaid'
  container.className = 'w-full min-w-0 overflow-hidden'
  for (const child of body.children) {
    if (child instanceof HTMLElement) child.style.display = 'none'
  }
  body.appendChild(container)
  block.setAttribute(VIEW_ATTRIBUTE, 'source')
  setSourceViewContent(container, source)
}

const showDiagram = (block: HTMLElement): void => {
  const body = getDiagramBody(block)
  const container = body?.querySelector<HTMLElement>('[data-mermaid-source-view]')
  if (container) {
    release(container)
    container.remove()
  }
  if (body) {
    for (const child of body.children) {
      if (child instanceof HTMLElement) child.style.display = ''
    }
  }
  block.removeAttribute(VIEW_ATTRIBUTE)
}

// Adds a source/rendered toggle to each mermaid block's action bar. The rendered SVG stays
// mounted (display: none) while the source is shown, so toggling back never re-renders.
const installMermaidViewToggle = (): (() => void) => {
  const decorate = (blocks?: Iterable<HTMLElement>): void => {
    const candidates = (
      blocks ? [...blocks] : [...document.querySelectorAll<HTMLElement>(MERMAID_BLOCK_SELECTOR)]
    ).filter((block) => block.isConnected && block.closest('.agent-markdown-root'))

    for (const block of candidates) {
      // The toggle only works once a rendered diagram has exposed its source; retry next scan.
      if (!block.querySelector(`svg[${MERMAID_RENDER_ID_ATTRIBUTE}]`)) continue

      for (const actions of block.querySelectorAll<HTMLElement>(
        `[data-streamdown="mermaid-block-actions"]:not([${DECORATED_ATTRIBUTE}])`
      )) {
        actions.setAttribute(DECORATED_ATTRIBUTE, '')
        const button = document.createElement('button')
        button.type = 'button'
        button.className = BUTTON_CLASS
        button.setAttribute(TOGGLE_ATTRIBUTE, '')
        button.addEventListener('click', () => {
          if (block.getAttribute(VIEW_ATTRIBUTE) === 'source') {
            showDiagram(block)
          } else {
            showSource(block)
          }
          syncButton(button, block)
        })
        actions.prepend(button)
      }
    }

    // Re-rendered diagrams (retry, streaming) replace the SVG: keep enabled/disabled state and
    // any visible source view in sync with the latest chart.
    for (const block of candidates) {
      const button = block.querySelector<HTMLButtonElement>(`[${TOGGLE_ATTRIBUTE}]`)
      if (!button) continue
      syncButton(button, block)
      const sourceView = getDiagramBody(block)?.querySelector<HTMLElement>(
        `[${SOURCE_VIEW_ATTRIBUTE}]`
      )
      const source = currentSource(block)
      if (sourceView && source !== undefined && sourceByContainer.get(sourceView) !== source) {
        setSourceViewContent(sourceView, source)
      }
    }
  }

  const onLanguageChanged = (): void => {
    for (const button of document.querySelectorAll<HTMLButtonElement>(`[${TOGGLE_ATTRIBUTE}]`)) {
      const block = button.closest(MERMAID_BLOCK_SELECTOR)
      if (block instanceof HTMLElement) syncButton(button, block)
    }
  }

  decorate()
  const unsubscribe = subscribeStreamdownMutations({
    wantsMermaidTouches: true,
    wantsMermaidRemovals: true,
    onRootRemoved: (root) => {
      for (const container of root.querySelectorAll<HTMLElement>('[data-mermaid-source-view]')) {
        // Invalidate pending imports immediately. React may be committing the parent.
        sourceByContainer.delete(container)
        queueMicrotask(() => {
          if (!sourceByContainer.has(container)) release(container)
        })
      }
    },
    onBatch: ({ touchedMermaidBlocks }) => {
      for (const container of readers.keys()) if (!container.isConnected) release(container)
      if (touchedMermaidBlocks.size > 0) decorate(touchedMermaidBlocks)
    }
  })
  i18next.on('languageChanged', onLanguageChanged)

  return () => {
    unsubscribe()
    for (const container of readers.keys()) release(container)
    i18next.off('languageChanged', onLanguageChanged)
    for (const block of document.querySelectorAll<HTMLElement>(
      `${MERMAID_BLOCK_SELECTOR}[${VIEW_ATTRIBUTE}="source"]`
    )) {
      showDiagram(block)
    }
    for (const button of document.querySelectorAll(`[${TOGGLE_ATTRIBUTE}]`)) button.remove()
    for (const actions of document.querySelectorAll(`[${DECORATED_ATTRIBUTE}]`)) {
      actions.removeAttribute(DECORATED_ATTRIBUTE)
    }
  }
}

export { installMermaidViewToggle }

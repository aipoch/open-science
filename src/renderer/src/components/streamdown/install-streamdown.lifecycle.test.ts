// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { installStreamdown } from './install-streamdown'
import { installMermaidHeightAnimation } from './mermaid-height-animation'
import {
  registerAgentMarkdownRoot,
  subscribeStreamdownMutations,
  type StreamdownMutationBatch
} from './mermaid-source-registry'

let cleanups: Array<() => void>
let saveBlobFile: ReturnType<typeof vi.fn>

const clickStreamdownBlobDownload = (): void => {
  const root = document.createElement('div')
  root.className = 'agent-markdown-root'
  const button = document.createElement('button')
  button.addEventListener('click', () => {
    const anchor = document.createElement('a')
    anchor.href = URL.createObjectURL(new Blob(['a,b'], { type: 'text/csv' }))
    anchor.download = 'result.csv'
    anchor.addEventListener('click', (event) => event.preventDefault())
    document.body.appendChild(anchor)
    anchor.click()
  })
  root.appendChild(button)
  document.body.appendChild(root)
  button.click()
}

beforeEach(() => {
  saveBlobFile = vi.fn().mockResolvedValue({ saved: true })
  ;(window as unknown as { api: unknown }).api = { saveBlobFile }
  cleanups = []
})

afterEach(() => {
  for (const cleanup of cleanups) cleanup()
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

describe('Streamdown installation lifecycle', () => {
  it('keeps shared URL hooks until the final caller disposes', () => {
    const originalCreateObjectURL = URL.createObjectURL
    const originalRevokeObjectURL = URL.revokeObjectURL
    const firstCleanup = installStreamdown()
    const secondCleanup = installStreamdown()
    cleanups.push(firstCleanup, secondCleanup)
    const installedCreateObjectURL = URL.createObjectURL
    const installedRevokeObjectURL = URL.revokeObjectURL

    expect(installedCreateObjectURL).not.toBe(originalCreateObjectURL)
    expect(installedRevokeObjectURL).not.toBe(originalRevokeObjectURL)

    firstCleanup()

    expect(URL.createObjectURL).toBe(installedCreateObjectURL)
    expect(URL.revokeObjectURL).toBe(installedRevokeObjectURL)

    secondCleanup()

    expect(URL.createObjectURL).not.toBe(installedCreateObjectURL)
    expect(URL.revokeObjectURL).not.toBe(installedRevokeObjectURL)
  })

  it('keeps the shared bridge installed when one caller disposes more than once', async () => {
    const firstCleanup = installStreamdown()
    const secondCleanup = installStreamdown()
    cleanups.push(firstCleanup, secondCleanup)

    firstCleanup()
    firstCleanup()
    clickStreamdownBlobDownload()
    await new Promise((resolve) => window.setTimeout(resolve, 0))

    expect(saveBlobFile).toHaveBeenCalledOnce()
  })

  it('clears pending image attribution before a later installation', async () => {
    const firstCleanup = installStreamdown()
    cleanups.push(firstCleanup)
    const root = document.createElement('div')
    root.className = 'agent-markdown-root'
    const imageWrapper = document.createElement('div')
    imageWrapper.dataset.streamdown = 'image-wrapper'
    const button = document.createElement('button')
    imageWrapper.appendChild(button)
    root.appendChild(imageWrapper)
    document.body.appendChild(root)

    button.click()
    await Promise.resolve()
    firstCleanup()
    cleanups.push(installStreamdown())

    const url = URL.createObjectURL(new Blob(['png'], { type: 'image/png' }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = 'image.png'
    anchor.addEventListener('click', (event) => event.preventDefault())
    document.body.appendChild(anchor)
    anchor.click()
    await new Promise((resolve) => window.setTimeout(resolve, 0))

    expect(saveBlobFile).not.toHaveBeenCalled()
  })
})

const flushMutations = (): Promise<void> => Promise.resolve()

describe('streamdown-dom-observer', () => {
  const observerCleanups: Array<() => void> = []

  afterEach(() => {
    while (observerCleanups.length > 0) observerCleanups.pop()?.()
    document.body.replaceChildren()
  })

  it('shares one subtree observer per .agent-markdown-root across all subscribers and never observes document.body with subtree: true', async () => {
    const observedCalls: Array<{ target: Node; options?: MutationObserverInit }> = []
    const NativeMutationObserver = globalThis.MutationObserver
    vi.spyOn(globalThis, 'MutationObserver').mockImplementation(function (
      this: MutationObserver,
      callback: MutationCallback
    ) {
      const instance = new NativeMutationObserver(callback)
      const originalObserve = instance.observe.bind(instance)
      instance.observe = (target: Node, options?: MutationObserverInit) => {
        observedCalls.push({ target, options })
        originalObserve(target, options)
      }
      return instance
    } as unknown as typeof MutationObserver)

    const batches: StreamdownMutationBatch[] = []
    observerCleanups.push(
      subscribeStreamdownMutations({
        wantsCodeBlockActions: true,
        onBatch: (batch) => batches.push(batch)
      }),
      subscribeStreamdownMutations({
        wantsMermaidAdditions: true,
        wantsMermaidRemovals: true,
        onBatch: (batch) => batches.push(batch)
      }),
      subscribeStreamdownMutations({
        wantsMermaidTouches: true,
        onBatch: (batch) => batches.push(batch)
      })
    )

    const bodySubtreeCalls = observedCalls.filter(
      (call) => call.target === document.body && call.options?.subtree === true
    )
    expect(bodySubtreeCalls).toEqual([])

    const root = document.createElement('div')
    root.className = 'agent-markdown-root'
    document.body.appendChild(root)
    await flushMutations()

    const rootSubtreeCalls = observedCalls.filter(
      (call) => call.target === root && call.options?.subtree === true
    )
    expect(rootSubtreeCalls).toHaveLength(1)

    const actions = document.createElement('div')
    actions.dataset.streamdown = 'code-block-actions'
    root.appendChild(actions)
    await flushMutations()

    expect(batches).toHaveLength(1)
    expect(batches[0]?.codeBlockActions.has(actions)).toBe(true)
  })

  it('ignores mutations inside #root outside .agent-markdown-root', async () => {
    const appRoot = document.createElement('div')
    appRoot.id = 'root'
    const composer = document.createElement('div')
    appRoot.appendChild(composer)
    document.body.appendChild(appRoot)

    const onBatch = vi.fn()
    observerCleanups.push(
      subscribeStreamdownMutations({
        wantsCodeBlockActions: true,
        wantsMermaidAdditions: true,
        wantsMermaidRemovals: true,
        wantsMermaidTouches: true,
        onBatch
      })
    )

    const markdownRoot = document.createElement('div')
    markdownRoot.className = 'agent-markdown-root'
    appRoot.appendChild(markdownRoot)
    observerCleanups.push(registerAgentMarkdownRoot(markdownRoot))

    const span = document.createElement('span')
    span.textContent = 'typing'
    composer.appendChild(span)
    await flushMutations()

    expect(onBatch).not.toHaveBeenCalled()
  })

  it('skips querySelectorAll for Shiki code-block-body spans, leaf elements, and text nodes', async () => {
    const markdownRoot = document.createElement('div')
    markdownRoot.className = 'agent-markdown-root'
    const codeBlock = document.createElement('div')
    codeBlock.dataset.streamdown = 'code-block'
    const body = document.createElement('div')
    body.dataset.streamdown = 'code-block-body'
    const pre = document.createElement('pre')
    const code = document.createElement('code')
    body.appendChild(pre)
    pre.appendChild(code)
    codeBlock.appendChild(body)
    markdownRoot.appendChild(codeBlock)
    document.body.appendChild(markdownRoot)

    const onBatch = vi.fn()
    observerCleanups.push(
      registerAgentMarkdownRoot(markdownRoot),
      subscribeStreamdownMutations({
        wantsCodeBlockActions: true,
        wantsMermaidAdditions: true,
        wantsMermaidRemovals: true,
        wantsMermaidTouches: true,
        onBatch
      })
    )

    const querySpy = vi.spyOn(Element.prototype, 'querySelectorAll')
    querySpy.mockClear()

    // Shiki syntax highlight wrapper with child token spans inside code-block-body
    const line = document.createElement('span')
    line.appendChild(document.createElement('span'))
    code.appendChild(line)
    // Leaf element and text node directly in markdownRoot
    markdownRoot.appendChild(document.createElement('p'))
    markdownRoot.appendChild(document.createTextNode('streaming text'))

    await flushMutations()

    expect(querySpy).not.toHaveBeenCalled()
    expect(onBatch).not.toHaveBeenCalled()
  })

  it('skips data-global-observer-skip subtrees inside .agent-markdown-root', async () => {
    const markdownRoot = document.createElement('div')
    markdownRoot.className = 'agent-markdown-root'
    const skipped = document.createElement('div')
    skipped.setAttribute('data-global-observer-skip', '')
    markdownRoot.appendChild(skipped)
    document.body.appendChild(markdownRoot)

    const onBatch = vi.fn()
    observerCleanups.push(
      registerAgentMarkdownRoot(markdownRoot),
      subscribeStreamdownMutations({
        wantsCodeBlockActions: true,
        wantsMermaidAdditions: true,
        onBatch
      })
    )

    const actions = document.createElement('div')
    actions.dataset.streamdown = 'code-block-actions'
    skipped.appendChild(actions)
    await flushMutations()

    expect(onBatch).not.toHaveBeenCalled()
  })

  it('keeps Mermaid height tracking across moves and releases blocks that leave Markdown', async () => {
    const observe = vi.fn()
    const unobserve = vi.fn()
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = observe
        unobserve = unobserve
        disconnect = vi.fn()
      }
    )
    observerCleanups.push(() => vi.unstubAllGlobals())

    const root = document.createElement('div')
    root.className = 'agent-markdown-root'
    const destination = document.createElement('div')
    const block = document.createElement('div')
    block.dataset.streamdown = 'mermaid-block'
    root.append(block, destination)
    document.body.append(root)
    observerCleanups.push(installMermaidHeightAnimation())
    expect(observe).toHaveBeenCalledWith(block)

    destination.append(block)
    await flushMutations()
    expect(unobserve).not.toHaveBeenCalled()
    expect(observe).toHaveBeenCalledTimes(1)

    root.append(block)
    document.body.append(block)
    await flushMutations()
    expect(unobserve).toHaveBeenCalledWith(block)
  })

  it('scans portal content after the parent connects it and observes later updates', async () => {
    const appRoot = document.createElement('div')
    appRoot.id = 'root'
    document.body.appendChild(appRoot)
    const root = document.createElement('div')
    root.className = 'agent-markdown-root'
    const actions = document.createElement('div')
    actions.dataset.streamdown = 'code-block-actions'
    root.appendChild(actions)

    const onBatch = vi.fn()
    observerCleanups.push(
      subscribeStreamdownMutations({
        wantsCodeBlockActions: true,
        wantsMermaidAdditions: true,
        onBatch
      }),
      registerAgentMarkdownRoot(root)
    )
    // PaneContentHost connects its portal in the parent's layout effect, after the child registers.
    appRoot.appendChild(root)
    await flushMutations()
    expect(onBatch).toHaveBeenCalledTimes(1)
    expect(onBatch.mock.calls[0]?.[0].codeBlockActions.has(actions)).toBe(true)

    const diagram = document.createElement('div')
    diagram.dataset.streamdown = 'mermaid-block'
    root.appendChild(diagram)
    await flushMutations()
    expect(onBatch).toHaveBeenCalledTimes(2)
    expect(onBatch.mock.calls[1]?.[0].addedMermaidBlocks.has(diagram)).toBe(true)
  })

  it('does not revive a portal registration cancelled before attachment', async () => {
    const appRoot = document.createElement('div')
    appRoot.id = 'root'
    document.body.appendChild(appRoot)
    const root = document.createElement('div')
    root.className = 'agent-markdown-root'
    const onBatch = vi.fn()
    observerCleanups.push(subscribeStreamdownMutations({ wantsMermaidAdditions: true, onBatch }))
    const diagram = document.createElement('div')
    diagram.dataset.streamdown = 'mermaid-block'
    root.appendChild(diagram)
    const unregister = registerAgentMarkdownRoot(root)
    unregister()
    appRoot.appendChild(root)
    await flushMutations()
    root.appendChild(diagram.cloneNode())
    await flushMutations()
    expect(onBatch).not.toHaveBeenCalled()
  })

  it('scans pre-populated children on registerAgentMarkdownRoot and notifies onRootRemoved on cleanup', () => {
    const appRoot = document.createElement('div')
    appRoot.id = 'root'
    document.body.appendChild(appRoot)

    const onBatch = vi.fn()
    const onRootRemoved = vi.fn()
    observerCleanups.push(
      subscribeStreamdownMutations({
        wantsCodeBlockActions: true,
        wantsMermaidAdditions: true,
        onBatch,
        onRootRemoved
      })
    )

    const markdownRoot = document.createElement('div')
    markdownRoot.className = 'agent-markdown-root'
    const mermaid = document.createElement('div')
    mermaid.dataset.streamdown = 'mermaid-block'
    markdownRoot.appendChild(mermaid)
    appRoot.appendChild(markdownRoot)

    const unregister = registerAgentMarkdownRoot(markdownRoot)
    expect(onBatch).toHaveBeenCalledTimes(1)
    expect(onBatch.mock.calls[0]?.[0].addedMermaidBlocks.has(mermaid)).toBe(true)

    unregister()
    expect(onRootRemoved).toHaveBeenCalledWith(markdownRoot)
  })
})

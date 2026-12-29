// @vitest-environment jsdom
import { noteText, noteView } from '@/components/source-editor/test-helpers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { initI18n, i18next } from '@/i18n'

vi.mock('./mermaid-source-highlight', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./mermaid-source-highlight')>()
  return { ...actual, highlightMermaidSource: vi.fn() }
})

import { highlightMermaidSource } from './mermaid-source-highlight'
import { registerAgentMarkdownRoot, rememberMermaidSource } from './mermaid-source-registry'
import { installMermaidViewToggle } from './mermaid-view-toggle'

const mockHighlight = vi.mocked(highlightMermaidSource)

const SOURCE = 'graph TD; A-->B'

const flushMutations = (): Promise<void> => Promise.resolve()

const createMermaidBlock = (
  renderId?: string
): { block: HTMLElement; actions: HTMLElement; body: HTMLElement; diagram?: HTMLElement } => {
  const root = document.createElement('div')
  root.className = 'agent-markdown-root'
  const block = document.createElement('div')
  block.dataset.streamdown = 'mermaid-block'
  const header = document.createElement('div')
  const actions = document.createElement('div')
  actions.dataset.streamdown = 'mermaid-block-actions'
  const body = document.createElement('div')
  let diagram: HTMLElement | undefined
  if (renderId) {
    diagram = document.createElement('div')
    diagram.dataset.streamdown = 'mermaid'
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('data-mermaid-render-id', renderId)
    diagram.appendChild(svg)
    body.appendChild(diagram)
  }
  block.append(header, actions, body)
  root.appendChild(block)
  document.body.appendChild(root)
  return { block, actions, body, diagram }
}

const findToggle = (actions: HTMLElement): HTMLButtonElement | null =>
  actions.querySelector('[data-mermaid-view-toggle]')

let uninstall: (() => void) | undefined

beforeEach(async () => {
  mockHighlight.mockReset()
  await initI18n('en')
  uninstall = installMermaidViewToggle()
})

afterEach(() => {
  uninstall?.()
  uninstall = undefined
  document.body.innerHTML = ''
})

describe('installMermaidViewToggle', () => {
  it('adds a toggle to the action bar once a sourced diagram exists', async () => {
    rememberMermaidSource('r-1', SOURCE)
    const { actions } = createMermaidBlock('r-1')
    await flushMutations()

    const toggle = findToggle(actions)
    expect(toggle).not.toBeNull()
    expect(toggle?.title).toBe('View source')
    expect(toggle?.getAttribute('aria-pressed')).toBe('false')
    expect(toggle?.disabled).toBe(false)
  })

  it('waits for the rendered diagram before adding the toggle', async () => {
    const { actions, body } = createMermaidBlock()
    await flushMutations()
    expect(findToggle(actions)).toBeNull()

    rememberMermaidSource('r-2', SOURCE)
    const diagram = document.createElement('div')
    diagram.dataset.streamdown = 'mermaid'
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('data-mermaid-render-id', 'r-2')
    diagram.appendChild(svg)
    body.appendChild(diagram)
    await flushMutations()

    expect(findToggle(actions)).not.toBeNull()
  })

  it('toggles between the source and the rendered diagram', async () => {
    rememberMermaidSource('r-3', SOURCE)
    const { actions, body, diagram } = createMermaidBlock('r-3')
    await flushMutations()
    const toggle = findToggle(actions)
    expect(toggle).not.toBeNull()

    toggle?.click()

    const sourceView = body.querySelector('[data-mermaid-source-view]')
    expect(sourceView?.textContent).toBe(SOURCE)
    expect(diagram?.style.display).toBe('none')
    expect(toggle?.title).toBe('View diagram')
    expect(toggle?.getAttribute('aria-pressed')).toBe('true')

    toggle?.click()

    expect(body.querySelector('[data-mermaid-source-view]')).toBeNull()
    expect(diagram?.style.display).toBe('')
    expect(toggle?.title).toBe('View source')
  })

  it('upgrades the source view with highlighted markup when the highlighter resolves', async () => {
    rememberMermaidSource('r-3b', SOURCE)
    const { actions, body } = createMermaidBlock('r-3b')
    await flushMutations()

    mockHighlight.mockImplementation((source, apply) => {
      apply({ html: `<span class="line">${source}</span>`, bg: '#ffffff', fg: '#1f2328' })
    })
    findToggle(actions)?.click()

    const code = body.querySelector('[data-mermaid-source-view] code')
    const pre = body.querySelector<HTMLElement>('[data-mermaid-source-view] pre')
    expect(code?.innerHTML).toBe('<span class="line">graph TD; A--&gt;B</span>')
    expect(pre?.style.getPropertyValue('--sdm-bg')).toBe('#ffffff')
    expect(pre?.style.getPropertyValue('--sdm-fg')).toBe('#1f2328')
    expect(mockHighlight).toHaveBeenCalledWith(SOURCE, expect.any(Function))
  })

  it('drops highlight deliveries that arrive after toggling back to the diagram', async () => {
    rememberMermaidSource('r-3c', SOURCE)
    const { actions, body } = createMermaidBlock('r-3c')
    await flushMutations()

    let deliver: ((highlight: { html: string }) => void) | undefined
    mockHighlight.mockImplementation((_source, apply) => {
      deliver = apply
    })
    const toggle = findToggle(actions)
    toggle?.click()
    const container = body.querySelector('[data-mermaid-source-view]')
    expect(container).not.toBeNull()

    toggle?.click()
    deliver?.({ html: '<span class="line">stale</span>' })

    expect(container?.querySelector('code')?.textContent).toBe(SOURCE)
    expect(container?.isConnected).toBe(false)
  })

  it('renders the source with the code-block gutter and one line span per line', async () => {
    rememberMermaidSource('r-3d', 'graph TD\n  A-->B')
    const { actions, body } = createMermaidBlock('r-3d')
    await flushMutations()
    findToggle(actions)?.click()

    const container = body.querySelector('[data-mermaid-source-view]')
    expect(container?.getAttribute('data-streamdown')).toBe('code-block-body')
    expect(container?.getAttribute('data-language')).toBe('mermaid')

    const code = container?.querySelector('code')
    expect(code?.className).toContain('[counter-reset:line]')
    const lines = code?.querySelectorAll(':scope > span') ?? []
    expect(lines).toHaveLength(2)
    expect(lines[0]?.className).toContain('counter(line)')
    expect(lines[0]?.textContent).toBe('graph TD')
    expect(lines[1]?.textContent).toBe('  A-->B')
  })

  it('refreshes a visible source view when the diagram re-renders', async () => {
    rememberMermaidSource('r-4', SOURCE)
    const { actions, body } = createMermaidBlock('r-4')
    await flushMutations()
    findToggle(actions)?.click()
    expect(body.querySelector('[data-mermaid-source-view]')?.textContent).toBe(SOURCE)

    rememberMermaidSource('r-5', 'graph TD; C-->D')
    body.querySelector('svg')?.setAttribute('data-mermaid-render-id', 'r-5')
    await flushMutations()

    expect(body.querySelector('[data-mermaid-source-view]')?.textContent).toBe('graph TD; C-->D')
  })

  it('disables the toggle when the diagram is replaced by an error panel', async () => {
    rememberMermaidSource('r-6', SOURCE)
    const { actions, body } = createMermaidBlock('r-6')
    await flushMutations()
    expect(findToggle(actions)?.disabled).toBe(false)

    body.querySelector('[data-streamdown="mermaid"]')?.remove()
    await flushMutations()

    expect(findToggle(actions)?.disabled).toBe(true)
  })

  // Regression: syncButton runs inside the MutationObserver callback. An unconditional
  // innerHTML rewrite queues another delivery forever, pegging the main thread — the app
  // freezes and diagrams never finish rendering. After the toggle settles the installer
  // must stop producing mutations entirely.
  it('stops mutating the DOM once the toggle has settled', async () => {
    rememberMermaidSource('r-9', SOURCE)
    const { actions } = createMermaidBlock('r-9')
    await flushMutations()
    await flushMutations()
    expect(findToggle(actions)).not.toBeNull()

    let mutations = 0
    const probe = new MutationObserver(() => {
      mutations += 1
    })
    probe.observe(actions, { childList: true, subtree: true, attributes: true })
    for (let round = 0; round < 5; round += 1) await flushMutations()
    probe.disconnect()

    expect(mutations).toBe(0)
  })

  it('does not rescan the document for unrelated child mutations', async () => {
    const { actions } = createMermaidBlock('r-10')
    await flushMutations()
    expect(findToggle(actions)).not.toBeNull()

    const querySelectorAll = vi.spyOn(document, 'querySelectorAll')
    querySelectorAll.mockClear()

    document.body.appendChild(document.createElement('aside'))
    await flushMutations()

    expect(querySelectorAll).not.toHaveBeenCalled()
    querySelectorAll.mockRestore()
  })

  it('translates the label when the language changes', async () => {
    rememberMermaidSource('r-7', SOURCE)
    const { actions } = createMermaidBlock('r-7')
    await flushMutations()
    expect(findToggle(actions)?.title).toBe('View source')

    await i18next.changeLanguage('de')
    expect(findToggle(actions)?.title).toBe('Quelle ansehen')

    await i18next.changeLanguage('zh-Hans')
    expect(findToggle(actions)?.title).toBe('查看源码')
  })

  it('leaves diagrams outside agent Markdown undecorated', async () => {
    const { block, actions } = createMermaidBlock('outside-root')
    block.parentElement!.className = ''
    await flushMutations()
    expect(findToggle(actions)).toBeNull()
  })

  it('does not revisit a settled diagram when a sibling paragraph is appended', async () => {
    rememberMermaidSource('sibling-mutation', SOURCE)
    const { block, actions } = createMermaidBlock('sibling-mutation')
    await flushMutations()
    await flushMutations()
    expect(findToggle(actions)).not.toBeNull()
    const query = vi.spyOn(block, 'querySelector')
    try {
      block.parentElement!.appendChild(document.createElement('p'))
      await flushMutations()
      expect(query).not.toHaveBeenCalled()
    } finally {
      query.mockRestore()
    }
  })

  it('restores the source view and removes buttons on uninstall', async () => {
    rememberMermaidSource('r-8', SOURCE)
    const { actions, body, diagram } = createMermaidBlock('r-8')
    await flushMutations()
    findToggle(actions)?.click()
    expect(body.querySelector('[data-mermaid-source-view]')).not.toBeNull()

    uninstall?.()
    uninstall = undefined

    expect(findToggle(actions)).toBeNull()
    expect(body.querySelector('[data-mermaid-source-view]')).toBeNull()
    expect(diagram?.style.display).toBe('')
  })
})

it('mounts the source reader for the current diagram only and disposes it on detach', async () => {
  rememberMermaidSource('current', SOURCE)
  const { block, actions, body } = createMermaidBlock('current')
  await flushMutations()
  const button = findToggle(actions)!
  button.click()
  await vi.waitFor(() => expect(body.querySelector('.cm-content')).toBeTruthy(), { timeout: 4000 })
  expect(noteText(body.querySelector<HTMLElement>('.cm-content')!)).toBe(SOURCE)
  button.click()
  expect(body.querySelector('.cm-content')).toBeNull()
  button.click()
  await vi.waitFor(() => expect(body.querySelector('.cm-content')).toBeTruthy())
  block.remove()
  await vi.waitFor(() => expect(body.querySelector('.cm-content')).toBeNull())
})

it('uses dual theme styles even when the plugin omits token.color', async () => {
  rememberMermaidSource('dual', SOURCE)
  const { actions, body } = createMermaidBlock('dual')
  await flushMutations()
  mockHighlight.mockImplementation((source, apply) =>
    apply({
      html: '',
      tokens: [
        [{ content: source, offset: 0, htmlStyle: { color: '#112233', '--shiki-dark': '#abcdef' } }]
      ]
    })
  )
  findToggle(actions)!.click()
  await vi.waitFor(() =>
    expect(body.querySelector('.cm-source-token')?.getAttribute('style')).toContain('#abcdef')
  )
})
it('destroys the reader when its whole registered markdown root leaves', async () => {
  rememberMermaidSource('root', SOURCE)
  const { actions, body, block } = createMermaidBlock('root')
  const root = block.parentElement!
  const unregister = registerAgentMarkdownRoot(root)
  await flushMutations()
  findToggle(actions)!.click()
  await vi.waitFor(() => expect(body.querySelector('.cm-content')).toBeTruthy(), { timeout: 4000 })
  const destroy = vi.spyOn(noteView(body.querySelector<HTMLElement>('.cm-content')!), 'destroy')
  unregister()
  root.remove()
  await vi.waitFor(() => expect(destroy).toHaveBeenCalledOnce())
})

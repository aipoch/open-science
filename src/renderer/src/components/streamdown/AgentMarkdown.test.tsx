// @vitest-environment jsdom
import { act, type PropsWithChildren } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const streamdownHarness = vi.hoisted(() => ({
  shouldThrow: true,
  codeImports: 0,
  mermaidImports: 0,
  disallowedElements: undefined as readonly string[] | undefined,
  allowedTags: undefined as Record<string, readonly string[]> | undefined,
  components: undefined as Record<string, unknown> | undefined,
  plugins: undefined as Record<string, unknown> | undefined,
  shikiTheme: undefined as unknown,
  mermaidOptions: undefined as unknown,
  animated: undefined as unknown,
  caret: undefined as string | undefined,
  blockComponent: undefined as unknown
}))

vi.mock('./code-highlighter-runtime', () => {
  streamdownHarness.codeImports += 1
  return { code: { name: 'shiki' } }
})
vi.mock('@streamdown/cjk', () => ({ cjk: {} }))
vi.mock('@streamdown/math', () => ({ createMathPlugin: () => ({}) }))
vi.mock('./mermaid-runtime', () => {
  streamdownHarness.mermaidImports += 1
  return { mermaid: { name: 'mermaid' } }
})
vi.mock('streamdown', async (importOriginal) => ({
  parseMarkdownIntoBlocks: (await importOriginal<typeof import('streamdown')>())
    .parseMarkdownIntoBlocks,
  Streamdown: ({
    children,
    animated,
    caret,
    components,
    allowedTags,
    disallowedElements,
    BlockComponent,
    plugins,
    shikiTheme,
    mermaid
  }: PropsWithChildren<{
    animated?: unknown
    caret?: string
    components?: Record<string, unknown>
    allowedTags?: Record<string, readonly string[]>
    disallowedElements?: readonly string[]
    BlockComponent?: unknown
    plugins?: Record<string, unknown>
    shikiTheme?: unknown
    mermaid?: unknown
  }>): React.JSX.Element => {
    if (streamdownHarness.shouldThrow) throw new Error('optimized Markdown chunk failed to load')
    streamdownHarness.components = components
    streamdownHarness.allowedTags = allowedTags
    streamdownHarness.disallowedElements = disallowedElements
    streamdownHarness.animated = animated
    streamdownHarness.caret = caret
    streamdownHarness.blockComponent = BlockComponent
    streamdownHarness.plugins = plugins
    streamdownHarness.shikiTheme = shikiTheme
    streamdownHarness.mermaidOptions = mermaid

    return <div data-testid="rich-markdown">{children}</div>
  }
}))

const { AgentMarkdown, PresentedAgentMarkdown } = await import('./AgentMarkdown')
const { SessionMessageLink } = await import('./SessionMessageLink')
const { AsyncStreamingBlock } = await import('./AsyncStreamingBlock')

describe('AgentMarkdown renderer recovery', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    streamdownHarness.shouldThrow = true
    streamdownHarness.disallowedElements = undefined
    streamdownHarness.allowedTags = undefined
    streamdownHarness.components = undefined
    streamdownHarness.plugins = undefined
    streamdownHarness.shikiTheme = undefined
    streamdownHarness.mermaidOptions = undefined
    streamdownHarness.animated = undefined
    streamdownHarness.caret = undefined
    streamdownHarness.blockComponent = undefined
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    container.remove()
  })

  it('does not request Mermaid or code highlighting for prose, lists, and tables', async () => {
    streamdownHarness.shouldThrow = false

    await act(async () => {
      root.render(
        <AgentMarkdown
          content={'Plain text\n\n- list item\n\n| Name | Value |\n| --- | --- |\n| A | 1 |'}
        />
      )
    })

    expect(streamdownHarness.codeImports).toBe(0)
    expect(streamdownHarness.mermaidImports).toBe(0)
    expect(streamdownHarness.plugins?.code).toBeUndefined()
    expect(streamdownHarness.plugins?.mermaid).toBeUndefined()
    expect(streamdownHarness.shikiTheme).toBeUndefined()
    expect(streamdownHarness.mermaidOptions).toBeUndefined()
  })

  it('loads code highlighting and its themes only after a fence appears', async () => {
    streamdownHarness.shouldThrow = false
    const content = '```ts\nconst value = 1\n```'

    await act(async () => {
      root.render(<AgentMarkdown content={content} />)
    })

    expect(streamdownHarness.codeImports).toBe(1)
    expect(streamdownHarness.mermaidImports).toBe(0)
    expect(streamdownHarness.plugins?.code).toEqual({ name: 'shiki' })
    expect(streamdownHarness.shikiTheme).toEqual(['github-light', 'github-light'])
    expect(container.querySelector('[data-testid="rich-markdown"]')?.textContent).toBe(content)
  })

  it('upgrades a streaming fence to Mermaid without dropping its readable source', async () => {
    streamdownHarness.shouldThrow = false

    await act(async () => {
      root.render(<PresentedAgentMarkdown content={'```mer'} isAnimating />)
    })

    expect(streamdownHarness.mermaidImports).toBe(0)
    expect(streamdownHarness.plugins?.mermaid).toBeUndefined()
    expect(container.querySelector('[data-testid="rich-markdown"]')?.textContent).toBe('```mer')

    const content = '```mermaid\ngraph TD\n  A --> B'
    await act(async () => {
      root.render(<PresentedAgentMarkdown content={content} isAnimating />)
    })

    expect(streamdownHarness.mermaidImports).toBe(1)
    expect(streamdownHarness.plugins?.mermaid).toEqual({ name: 'mermaid' })
    expect(streamdownHarness.mermaidOptions).toBeDefined()
    expect(container.querySelector('[data-testid="rich-markdown"]')?.textContent).toBe(content)
  })

  it.each([
    ['Parse error on line 2: unexpected token', false],
    ['Lexical error on line 3. Unrecognized text.', false],
    ['No diagram type detected matching given configuration for text: invalid', false],
    ['Failed to fetch dynamically imported module', true]
  ])('offers retry only when the rendering error may recover: %s', async (error, retryable) => {
    streamdownHarness.shouldThrow = false
    await act(async () =>
      root.render(<AgentMarkdown content={'```mermaid\ngraph TD; A-->B\n```'} />)
    )
    const Panel = (
      streamdownHarness.mermaidOptions as {
        errorComponent: React.ComponentType<{ chart: string; error: string; retry: () => void }>
      }
    ).errorComponent
    const retry = vi.fn()
    act(() => root.render(<Panel chart="invalid source" error={error} retry={retry} />))
    expect(container.textContent).toContain('View source')
    expect(container.textContent).toContain('invalid source')
    const button = Array.from(container.querySelectorAll('button')).find(
      (item) => item.textContent === 'Retry'
    )
    expect(Boolean(button)).toBe(retryable)
    if (button) {
      act(() => button.click())
      expect(retry).toHaveBeenCalledOnce()
    }
  })

  it('loads plugins for code and Mermaid fences nested in Markdown containers', async () => {
    streamdownHarness.shouldThrow = false

    const listCode = '- ```ts\n  const value = 1\n  ```'
    await act(async () => {
      root.render(<AgentMarkdown content={listCode} />)
    })
    expect(streamdownHarness.plugins?.code).toEqual({ name: 'shiki' })

    const quotedMermaid = '> ```mermaid\n> graph TD\n>   A --> B\n> ```'
    await act(async () => {
      root.render(<AgentMarkdown content={quotedMermaid} />)
    })
    expect(streamdownHarness.plugins?.mermaid).toEqual({ name: 'mermaid' })
    expect(container.querySelector('[data-testid="rich-markdown"]')?.textContent).toBe(
      quotedMermaid
    )
  })

  it('loads plugins for fences on indented list continuations', async () => {
    streamdownHarness.shouldThrow = false

    const listCode = '- Code sample:\n\n    ```ts\n    const value = 1\n    ```'
    await act(async () => {
      root.render(<AgentMarkdown content={listCode} />)
    })
    expect(streamdownHarness.plugins?.code).toEqual({ name: 'shiki' })

    const listMermaid =
      '- Outer item\n    - Inner item\n      ```mermaid\n      graph TD\n        A --> B\n      ```'
    await act(async () => {
      root.render(<AgentMarkdown content={listMermaid} />)
    })
    expect(streamdownHarness.plugins?.mermaid).toEqual({ name: 'mermaid' })
    expect(container.querySelector('[data-testid="rich-markdown"]')?.textContent).toBe(listMermaid)
  })

  it('keeps rich Markdown structure and sibling UI visible when Streamdown fails', async () => {
    const content = [
      '## Iris EDA 完成',
      '',
      '- **150 rows** from `load_iris`',
      '',
      '| species | count |',
      '| --- | --- |',
      '| setosa | 50 |',
      '',
      '```text',
      'sepal length  5.006',
      '```'
    ].join('\n')
    await act(async () => {
      root.render(
        <section>
          <span data-testid="workspace-sibling">Workspace controls</span>
          <AgentMarkdown content={content} />
        </section>
      )
    })

    expect(container.querySelector('[data-testid="workspace-sibling"]')?.textContent).toBe(
      'Workspace controls'
    )
    const fallback = container.querySelector('[data-agent-markdown-fallback]')
    expect(fallback?.querySelector('h2')?.textContent).toBe('Iris EDA 完成')
    expect(fallback?.querySelector('strong')?.textContent).toBe('150 rows')
    expect(fallback?.querySelector('code')?.textContent).toBe('load_iris')
    expect(fallback?.querySelector('table tbody tr')?.textContent).toContain('setosa')
    expect(fallback?.querySelector('pre')?.textContent).toContain('sepal length  5.006')
    expect(fallback?.textContent).not.toContain('## Iris')
    expect(container.querySelector('[data-agent-markdown-source-fallback]')).toBeNull()
  })

  it('does not load media or activate links in the readable fallback', async () => {
    await act(async () => {
      root.render(
        <AgentMarkdown
          content={
            '[Report](https://example.com) ![remote figure](https://example.com/image.png) <img src="https://example.com/hidden.png">'
          }
        />
      )
    })

    const fallback = container.querySelector('[data-agent-markdown-fallback]')
    expect(fallback?.textContent).toContain('Report')
    expect(fallback?.textContent).toContain('remote figure')
    expect(fallback?.textContent).toContain('hidden.png')
    expect(fallback?.querySelector('a, img')).toBeNull()
  })

  it('uses a caller-provided fallback when rich Markdown rendering fails', async () => {
    await act(async () => {
      root.render(
        <AgentMarkdown
          content="render-only-internal-content"
          fallback={<pre data-testid="custom-markdown-fallback">Original source</pre>}
        />
      )
    })

    expect(container.querySelector('[data-agent-markdown-fallback]')).toBeNull()
    expect(container.querySelector('[data-testid="custom-markdown-fallback"]')?.textContent).toBe(
      'Original source'
    )
    expect(container.textContent).not.toContain('render-only-internal-content')
  })

  it('retries rich rendering when the message content changes after a failure', async () => {
    await act(async () => {
      root.render(<AgentMarkdown content="Initial message" />)
    })

    streamdownHarness.shouldThrow = false
    await act(async () => {
      root.render(<AgentMarkdown content="Recovered message" />)
    })

    expect(container.querySelector('[data-agent-markdown-fallback]')).toBeNull()
    expect(container.querySelector('[data-testid="rich-markdown"]')?.textContent).toBe(
      'Recovered message'
    )
  })

  it('retries rich rendering when streaming finishes with the same content', async () => {
    await act(async () =>
      root.render(<PresentedAgentMarkdown content="Final answer" isAnimating />)
    )
    expect(container.querySelector('[data-agent-markdown-fallback]')).not.toBeNull()

    streamdownHarness.shouldThrow = false
    await act(async () => root.render(<PresentedAgentMarkdown content="Final answer" />))

    expect(container.querySelector('[data-agent-markdown-fallback]')).toBeNull()
    expect(container.querySelector('[data-testid="rich-markdown"]')?.textContent).toBe(
      'Final answer'
    )
  })

  it('settles on the readable fallback when a completed message still cannot render', async () => {
    await act(async () =>
      root.render(<PresentedAgentMarkdown content="## Final answer" isAnimating />)
    )
    await act(async () => root.render(<PresentedAgentMarkdown content="## Final answer" />))

    expect(container.querySelector('[data-agent-markdown-fallback] h2')?.textContent).toBe(
      'Final answer'
    )
    const richFailures = (): number =>
      vi
        .mocked(console.error)
        .mock.calls.filter(([message]) =>
          String(message).startsWith('Failed to render rich Markdown')
        ).length
    const failures = richFailures()
    await act(async () => root.render(<PresentedAgentMarkdown content="## Final answer" />))
    expect(richFailures()).toBe(failures)
  })

  it('blocks network-fetching media elements when media is disabled', async () => {
    streamdownHarness.shouldThrow = false

    await act(async () => {
      root.render(<AgentMarkdown content="Untrusted preview" allowMedia={false} />)
    })

    expect(streamdownHarness.disallowedElements).toEqual(
      expect.arrayContaining(['img', 'video', 'audio', 'source', 'track', 'use'])
    )
  })

  it('opts into the session link renderer without changing default AgentMarkdown callers', async () => {
    streamdownHarness.shouldThrow = false

    await act(async () => {
      root.render(<AgentMarkdown content="Plain shared markdown" />)
    })
    expect(streamdownHarness.components?.a).toBeUndefined()

    await act(async () => {
      root.render(<AgentMarkdown content="Session markdown" sessionLinks />)
    })
    expect(streamdownHarness.components?.a).toBe(SessionMessageLink)
  })

  it('lets a session surface override one renderer while retaining its other custom components', async () => {
    streamdownHarness.shouldThrow = false
    const ArtifactLink = (): React.JSX.Element => <span>Artifact link</span>
    const ArtifactImage = (): React.JSX.Element => <span>Artifact image</span>

    await act(async () => {
      root.render(
        <AgentMarkdown
          content="Session artifact"
          sessionLinks
          components={{ a: ArtifactLink, 'session-artifact-image': ArtifactImage }}
        />
      )
    })

    expect(streamdownHarness.components?.a).toBe(ArtifactLink)
    expect(streamdownHarness.components?.['session-artifact-image']).toBe(ArtifactImage)
  })

  it('adds extension tags and renderers without dropping the shared safety allowlist', async () => {
    streamdownHarness.shouldThrow = false
    const Added = (): React.JSX.Element => <ins>Added</ins>

    await act(async () => {
      root.render(
        <AgentMarkdown
          content="Changed content"
          extension={{
            allowedTags: { 'managed-diff-added-r4nd0m': [] },
            components: { 'managed-diff-added-r4nd0m': Added }
          }}
        />
      )
    })

    expect(streamdownHarness.allowedTags?.ins).toEqual([])
    expect(streamdownHarness.allowedTags?.['managed-diff-added-r4nd0m']).toEqual([])
    expect(streamdownHarness.components?.['managed-diff-added-r4nd0m']).toBe(Added)
  })

  it('uses the cost-aware streaming block adapter', async () => {
    streamdownHarness.shouldThrow = false

    await act(async () => {
      root.render(<AgentMarkdown content={'```ts\nconst value = 1'} isAnimating />)
    })

    expect(streamdownHarness.blockComponent).toBe(AsyncStreamingBlock)
  })

  it('reveals one whole paragraph without a caret, then applies a corrected tail', async () => {
    vi.useFakeTimers()
    streamdownHarness.shouldThrow = false
    const prefix = 'First paragraph.\n\n'
    await act(async () => root.render(<AgentMarkdown content={prefix + 'draft'} isAnimating />))
    expect(streamdownHarness.caret).toBeUndefined()
    expect(streamdownHarness.animated).toBe(false)
    const markdown = container.querySelector('[data-testid="rich-markdown"]')
    expect(markdown?.textContent).toBe('')
    await act(async () => vi.advanceTimersByTimeAsync(200))
    expect(markdown?.textContent).toBe(prefix)
    await act(async () => root.render(<AgentMarkdown content={prefix + 'corrected'} isAnimating />))
    expect(markdown?.textContent).toBe(prefix + 'corrected')
  })
})

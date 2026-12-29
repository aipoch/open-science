import { beforeEach, describe, expect, it, vi } from 'vitest'

const highlight = vi.fn()
const supportsLanguage = vi.fn(() => true)

vi.mock('./code-highlighter-runtime', () => ({
  code: {
    name: 'shiki',
    type: 'code-highlighter',
    highlight,
    supportsLanguage,
    getSupportedLanguages: () => ['mermaid'],
    getThemes: () => ['github-light-high-contrast', 'github-dark-high-contrast']
  }
}))

import type { HighlightResult } from '@streamdown/code'

import { highlightMermaidSource } from './mermaid-source-highlight'

const tokensResult = (content: string): HighlightResult => ({
  tokens: [[{ content, color: '#0550ae', fontStyle: 0, offset: 0 }]],
  fg: '#1f2328',
  bg: '#ffffff'
})

beforeEach(() => {
  highlight.mockReset()
  supportsLanguage.mockReset().mockReturnValue(true)
})

describe('highlightMermaidSource', () => {
  it('delivers source tokens for supported mermaid source', async () => {
    highlight.mockReturnValue(tokensResult('graph TD; highlight-sync'))
    const apply = vi.fn()

    highlightMermaidSource('graph TD; highlight-sync', apply)
    await vi.waitFor(() => expect(apply).toHaveBeenCalled())

    expect(apply).toHaveBeenCalledWith({
      tokens: tokensResult('graph TD; highlight-sync').tokens
    })
    expect(highlight).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'graph TD; highlight-sync',
        language: 'mermaid',
        themes: ['github-light-high-contrast', 'github-dark-high-contrast']
      }),
      expect.any(Function)
    )
  })

  it('delivers asynchronously when the highlighter is still warming up', async () => {
    highlight.mockImplementation((_options, callback) => {
      queueMicrotask(() => callback(tokensResult('graph TD; highlight-async')))
      return null
    })
    const apply = vi.fn()

    highlightMermaidSource('graph TD; highlight-async', apply)
    await vi.waitFor(() =>
      expect(apply).toHaveBeenCalledWith({
        tokens: tokensResult('graph TD; highlight-async').tokens
      })
    )
  })

  it('serves repeat requests from the cache without re-highlighting', async () => {
    highlight.mockReturnValue(tokensResult('graph TD; highlight-cache'))
    const first = vi.fn()
    const second = vi.fn()

    highlightMermaidSource('graph TD; highlight-cache', first)
    await vi.waitFor(() => expect(first).toHaveBeenCalled())
    highlightMermaidSource('graph TD; highlight-cache', second)

    expect(second).toHaveBeenCalledWith({
      tokens: tokensResult('graph TD; highlight-cache').tokens
    })
    expect(highlight).toHaveBeenCalledTimes(1)
  })

  it('never delivers when the grammar is unsupported', async () => {
    supportsLanguage.mockReturnValue(false)
    const apply = vi.fn()

    highlightMermaidSource('graph TD; unsupported', apply)
    await Promise.resolve()
    await Promise.resolve()

    expect(apply).not.toHaveBeenCalled()
    expect(highlight).not.toHaveBeenCalled()
  })
})

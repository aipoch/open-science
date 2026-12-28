// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { highlightResult, installFakeHighlightWorker } from './code-highlight-worker.test-utils'

const highlighter = vi.hoisted(() => ({
  supportsLanguage: () => true,
  getThemes: () => ['light', 'dark'],
  highlight: vi.fn((): unknown => null)
}))

vi.mock('@/components/streamdown/use-code-highlighter', () => ({
  useCodeHighlighter: () => highlighter
}))

let fake: ReturnType<typeof installFakeHighlightWorker>
let client: typeof import('./code-highlight-worker-client')
let HighlightedCodeLines: typeof import('./HighlightedCodeLines').HighlightedCodeLines

const tokens = (): HTMLElement[] => screen.queryAllByTestId('source-code-token')

// Highlights one source through the worker so it lands in the shared off-thread cache.
const highlightInWorker = async (code: string): Promise<void> => {
  const job = client.highlightOffThread(`python\0${code}`, code, 'python')!
  fake.worker().replyLatest()
  await job.promise
}

beforeEach(async () => {
  highlighter.highlight.mockReset().mockReturnValue(null)
  fake = installFakeHighlightWorker()
  client = await import('./code-highlight-worker-client')
  ;({ HighlightedCodeLines } = await import('./HighlightedCodeLines'))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('HighlightedCodeLines with deferHighlight', () => {
  it('keeps a mounted row colored after its worker cache entry is evicted', async () => {
    await highlightInWorker('x = 1')
    const view = render(<HighlightedCodeLines code="x = 1" language="python" deferHighlight />)
    expect(tokens()).toHaveLength(1)

    // Other rows push more than the cache limit through the worker.
    for (let index = 0; index < 201; index++) await highlightInWorker(`y = ${index}`)
    await act(async () => {
      view.rerender(<HighlightedCodeLines code="x = 1" language="python" deferHighlight />)
    })

    expect(tokens()).toHaveLength(1)
  })

  it('falls back to idle main-thread highlighting when the worker fails', async () => {
    highlighter.highlight.mockReturnValue(highlightResult('z = 2'))
    render(<HighlightedCodeLines code="z = 2" language="python" deferHighlight />)
    expect(highlighter.highlight).not.toHaveBeenCalled()

    await act(async () => fake.worker().crash())
    await act(() => new Promise((resolve) => setTimeout(resolve, 200)))

    expect(highlighter.highlight).toHaveBeenCalledOnce()
    expect(tokens()).toHaveLength(1)
  })
})

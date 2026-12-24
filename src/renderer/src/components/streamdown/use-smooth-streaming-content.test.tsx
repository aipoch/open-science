// @vitest-environment jsdom
import { renderHook } from '@testing-library/react'
import { act, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useSmoothStreamingContent } from './use-smooth-streaming-content'

type Snapshot = { content: string; presenting: boolean }

const Probe = ({
  content,
  sourceOpen,
  snapshots,
  animateOnMount
}: {
  content: string
  sourceOpen: boolean
  snapshots: Snapshot[]
  animateOnMount?: boolean
}): null => {
  const presentation = useSmoothStreamingContent(content, sourceOpen, animateOnMount)
  const last = snapshots[snapshots.length - 1]
  if (
    !last ||
    last.content !== presentation.content ||
    last.presenting !== presentation.isPresenting
  ) {
    snapshots.push({ content: presentation.content, presenting: presentation.isPresenting })
  }
  return null
}

describe('useSmoothStreamingContent', () => {
  let container: HTMLDivElement
  let root: Root
  let snapshots: Snapshot[]

  beforeEach(() => {
    vi.useFakeTimers()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    snapshots = []
  })

  afterEach(() => {
    act(() => root.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
    container.remove()
  })

  const renderProbe = async (content: string, sourceOpen = true): Promise<void> => {
    await act(async () => {
      root.render(<Probe content={content} sourceOpen={sourceOpen} snapshots={snapshots} />)
    })
  }

  const advance = async (ms: number): Promise<void> => {
    await act(async () => vi.advanceTimersByTimeAsync(ms))
  }

  it('accepts a provider burst beyond the engine argument limit and preserves exact Unicode through stop', async () => {
    const target = 'a'.repeat(220_000) + '👩‍🔬e\u0301'.repeat(32)
    await renderProbe('prefix')
    await renderProbe('prefix' + target)
    await advance(600)
    const partial = snapshots.at(-1)!.content
    expect(partial.length).toBeGreaterThan(0)
    expect(('prefix' + target).startsWith(partial)).toBe(true)
    await renderProbe('prefix' + target, false)
    expect(snapshots.at(-1)?.content).toBe('prefix' + target)
    await advance(1_000)
    expect(snapshots.at(-1)).toEqual({ content: 'prefix' + target, presenting: false })
  })

  it('bounds the entire drain even if transitionend is missing and the final text changes', async () => {
    const { result, rerender } = renderHook(
      ({ text, open }) => useSmoothStreamingContent(text, open),
      { initialProps: { text: 'First', open: true } }
    )
    act(() => result.current.reveal.onRevealChange(true))
    rerender({ text: 'First', open: false })
    await advance(1200)
    expect(result.current.isPresenting).toBe(true)
    rerender({ text: 'First and last', open: false })
    await advance(700)
    expect(result.current.content).toBe('First and last')
    expect(result.current.isPresenting).toBe(false)
  })

  it('applies persisted updates to a closed row without starting presentation', async () => {
    await renderProbe('Saved', false)
    await renderProbe('Saved response', false)
    expect(snapshots.at(-1)).toEqual({ content: 'Saved response', presenting: false })
  })

  it('preserves intentional animation of a source mounted already closed', async () => {
    await act(async () =>
      root.render(
        <Probe content="queued reply" sourceOpen={false} animateOnMount snapshots={snapshots} />
      )
    )
    expect(snapshots.at(-1)).toEqual({ content: '', presenting: true })
    await advance(200)
    await advance(300)
    expect(snapshots.at(-1)).toEqual({ content: 'queued reply', presenting: false })
  })

  it('cleans pending animation when unmounted under StrictMode', async () => {
    await act(async () =>
      root.render(
        <StrictMode>
          <Probe content={'a'.repeat(1_000)} sourceOpen snapshots={snapshots} />
        </StrictMode>
      )
    )
    await advance(600)
    expect(snapshots.at(-1)!.presenting).toBe(true)
    await act(async () => root.render(null))
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps releasing whole blocks under uninterrupted provider updates', async () => {
    let text = ''
    for (let index = 0; index < 40; index++) {
      text += '第' + index + '段。\n\n'
      await renderProbe(text)
      await advance(50)
    }
    const commits = snapshots.filter(({ content }) => content.length > 0)
    expect(commits.length).toBeGreaterThan(3)
    expect(commits.length).toBeLessThan(20)
    for (const { content } of commits) {
      expect(text.startsWith(content)).toBe(true)
      expect(content.endsWith('\n\n')).toBe(true)
    }
    await renderProbe(text, false)
    expect(snapshots.at(-1)).toEqual({ content: text, presenting: true })
    await advance(300)
    expect(snapshots.at(-1)?.presenting).toBe(false)
  })

  it('reveals a paused sentence before a tool call without splitting live text or code', async () => {
    await renderProbe('Next step.')
    await advance(500)
    await renderProbe('Next step. 继续。')
    await advance(500)
    expect(snapshots.at(-1)?.content).toBe('')
    await advance(400)
    expect(snapshots.at(-1)).toEqual({ content: 'Next step. 继续。', presenting: true })

    const code = 'Next step. 继续。\n\n```ts\nvalue.'
    await renderProbe(code)
    await advance(200)
    await advance(1000)
    expect(snapshots.at(-1)?.content.trim()).toBe('Next step. 继续。')
  })

  it('holds a short tail, then lets it expand before releasing the next row', async () => {
    const text = '完整回答。'
    await renderProbe(text)
    await advance(600)
    expect(snapshots.at(-1)?.content).toBe('')
    await renderProbe(text, false)
    await advance(200)
    expect(snapshots.at(-1)).toEqual({ content: text, presenting: true })
    await advance(300)
    expect(snapshots.at(-1)?.presenting).toBe(false)
  })

  it('counts only unseen blocks when deciding whether to flush on close', async () => {
    const prefix = '已展示。\n\n'.repeat(5)
    await renderProbe(prefix + '末段')
    for (let i = 0; i < 5; i++) await advance(200)
    expect(snapshots.at(-1)?.content).toBe(prefix)
    await renderProbe(prefix + '末段', false)
    expect(snapshots.at(-1)?.presenting).toBe(true)
    await advance(200)
    expect(snapshots.at(-1)).toEqual({ content: prefix + '末段', presenting: true })
  })

  it('resumes from the exact partial text committed when hidden', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    try {
      await renderProbe('未完')
      visibility.mockReturnValue('hidden')
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(snapshots.at(-1)).toEqual({ content: '未完', presenting: false })
      visibility.mockReturnValue('visible')
      await renderProbe('未完待续。\n\n')
      await advance(200)
      expect(snapshots.at(-1)?.content).toBe('未完待续。\n\n')
    } finally {
      visibility.mockRestore()
    }
  })

  it('paces new text after mounting a restored streaming row without replaying history', async () => {
    const show = async (text: string): Promise<void> =>
      act(async () =>
        root.render(
          <Probe content={text} sourceOpen animateOnMount={false} snapshots={snapshots} />
        )
      )
    await show('已有内容')
    await show('已有内容新增')
    expect(snapshots.at(-1)?.content).toBe('已有内容')
    await show('已有内容新增。\n\n')
    await advance(200)
    expect(snapshots.at(-1)?.content).toBe('已有内容新增。\n\n')
  })

  it('replaces a rewritten source without clearing the row or replaying stale work', async () => {
    await renderProbe('旧段。\n\n排队。\n\n')
    await advance(200)
    await renderProbe('已修订')
    await advance(600)
    expect(snapshots.at(-1)?.content).toBe('已修订')
  })

  it('reveals immediately when reduced motion is requested', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined
    }))

    const target = 'd'.repeat(5000)
    await renderProbe(target)

    const last = snapshots[snapshots.length - 1]
    expect(last?.content).toBe(target)
  })
})

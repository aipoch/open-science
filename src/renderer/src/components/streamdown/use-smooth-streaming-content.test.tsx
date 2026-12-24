// @vitest-environment jsdom
import { act, renderHook, type RenderHookResult } from '@testing-library/react'
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useSmoothStreamingContent } from './use-smooth-streaming-content'

const setup = (
  content: string,
  open = true,
  animateOnMount = open
): RenderHookResult<
  ReturnType<typeof useSmoothStreamingContent>,
  { text: string; sourceOpen: boolean }
> =>
  renderHook(
    ({ text, sourceOpen }) => useSmoothStreamingContent(text, sourceOpen, animateOnMount),
    { initialProps: { text: content, sourceOpen: open }, wrapper: StrictMode }
  )

describe('useSmoothStreamingContent', () => {
  let hook: ReturnType<typeof setup> | undefined

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    hook?.unmount()
    hook = undefined
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const renderProbe = (text: string, sourceOpen = true, animateOnMount = sourceOpen): void => {
    if (hook) hook.rerender({ text, sourceOpen })
    else hook = setup(text, sourceOpen, animateOnMount)
  }

  const current = (): { content: string; presenting: boolean } => {
    const { content, isAnimating } = hook!.result.current
    return { content, presenting: isAnimating }
  }

  const advance = async (ms: number): Promise<void> => {
    await act(async () => vi.advanceTimersByTimeAsync(ms))
  }

  it.each(['First second', '短句。\n', '# Heading\n', '```ts\nconst x = 1\n```\n'])(
    'releases a paused block without a paragraph break: %s',
    async (text) => {
      renderProbe(text)
      await advance(900)
      expect(current()).toEqual({ content: text, presenting: true })
    }
  )

  it.each(['> ```ts\n> obj.', '- ```js\n  obj.'])(
    'keeps a nested fence buffered: %s',
    async (text) => {
      renderProbe(text)
      await advance(900)
      expect(current().content).toBe('')
    }
  )

  it('bounds the entire drain even if transitionend is missing and the final text changes', async () => {
    const { result, rerender } = renderHook(
      ({ text, open }) => useSmoothStreamingContent(text, open),
      { initialProps: { text: 'First', open: true } }
    )
    act(() => result.current.reveal.onRevealChange(true))
    rerender({ text: 'First', open: false })
    await advance(1200)
    expect(result.current.isAnimating).toBe(true)
    rerender({ text: 'First and last', open: false })
    await advance(700)
    expect(result.current.content).toBe('First and last')
    expect(result.current.isAnimating).toBe(false)
  })

  it('counts the quiet interval before a delayed close against the drain budget', async () => {
    renderProbe('final burst')
    act(() => hook!.result.current.reveal.onRevealChange(true))
    await advance(950)
    renderProbe('final burst', false)
    await advance(450)
    expect(current().presenting).toBe(true)
    await advance(500)
    expect(current()).toEqual({ content: 'final burst', presenting: false })
  })

  it('applies persisted updates to a closed row without starting presentation', () => {
    renderProbe('Saved', false)
    renderProbe('Saved response', false)
    expect(current()).toEqual({ content: 'Saved response', presenting: false })
  })

  it('preserves intentional animation of a source mounted already closed', async () => {
    renderProbe('queued reply', false, true)
    expect(current()).toEqual({ content: '', presenting: true })
    await advance(200)
    await advance(300)
    expect(current()).toEqual({ content: 'queued reply', presenting: false })
  })

  it('cleans pending animation when unmounted under StrictMode', async () => {
    renderProbe('a'.repeat(1000))
    await advance(600)
    expect(current().presenting).toBe(true)
    hook!.unmount()
    hook = undefined
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps releasing whole blocks under uninterrupted provider updates', async () => {
    const commits = new Set<string>()
    let text = ''
    for (let index = 0; index < 40; index++) {
      text += '第' + index + '段。\n\n'
      renderProbe(text)
      await advance(50)
      if (current().content) commits.add(current().content)
    }
    expect(commits.size).toBeGreaterThan(3)
    expect(commits.size).toBeLessThan(20)
    for (const content of commits) {
      expect(text.startsWith(content)).toBe(true)
      expect(content.endsWith('\n\n')).toBe(true)
    }
    renderProbe(text, false)
    expect(current()).toEqual({ content: text, presenting: true })
    await advance(300)
    expect(current().presenting).toBe(false)
  })

  it('reveals a paused sentence before a tool call without splitting live text or code', async () => {
    renderProbe('Next step.')
    await advance(500)
    renderProbe('Next step. 继续。')
    await advance(500)
    expect(current().content).toBe('')
    await advance(400)
    expect(current()).toEqual({ content: 'Next step. 继续。', presenting: true })

    const code = 'Next step. 继续。\n\n```ts\nvalue.'
    renderProbe(code)
    await advance(200)
    await advance(1000)
    expect(current().content.trim()).toBe('Next step. 继续。')
  })

  it('holds a short tail, then lets it expand before releasing the next row', async () => {
    const text = '完整回答。'
    renderProbe(text)
    await advance(600)
    expect(current().content).toBe('')
    renderProbe(text, false)
    await advance(200)
    expect(current()).toEqual({ content: text, presenting: true })
    await advance(300)
    expect(current().presenting).toBe(false)
  })

  it('counts only unseen blocks when deciding whether to flush on close', async () => {
    const prefix = '已展示。\n\n'.repeat(5)
    renderProbe(prefix + '末段')
    for (let i = 0; i < 5; i++) await advance(200)
    expect(current().content).toBe(prefix)
    renderProbe(prefix + '末段', false)
    expect(current().presenting).toBe(true)
    await advance(200)
    expect(current()).toEqual({ content: prefix + '末段', presenting: true })
  })

  it('resumes from the exact partial text committed when hidden', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    try {
      renderProbe('未完')
      visibility.mockReturnValue('hidden')
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(current()).toEqual({ content: '未完', presenting: false })
      visibility.mockReturnValue('visible')
      renderProbe('未完待续。\n\n')
      await advance(200)
      expect(current().content).toBe('未完待续。\n\n')
    } finally {
      visibility.mockRestore()
    }
  })

  it('paces new text after mounting a restored streaming row without replaying history', async () => {
    const show = (text: string): void => renderProbe(text, true, false)
    show('已有内容')
    show('已有内容新增')
    expect(current().content).toBe('已有内容')
    show('已有内容新增。\n\n')
    await advance(200)
    expect(current().content).toBe('已有内容新增。\n\n')
  })

  it('replaces a rewritten source without clearing the row or replaying stale work', async () => {
    renderProbe('旧段。\n\n排队。\n\n')
    await advance(200)
    renderProbe('已修订')
    await advance(600)
    expect(current().content).toBe('已修订')
  })

  it('reveals immediately when reduced motion is requested', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined
    }))

    const target = 'd'.repeat(5000)
    renderProbe(target)

    expect(current().content).toBe(target)
  })
})

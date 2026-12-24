// @vitest-environment jsdom
import { act, render, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useSmoothStreamingContent } from './use-smooth-streaming-content'
import { AnimatedPresentationContainer } from './AnimatedPresentationContainer'
import { revealDuration, useAnimatedPresentationHeight } from './use-animated-presentation-height'

describe('useAnimatedPresentationHeight', () => {
  let reflow: () => void
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          reflow = callback
        }
        observe = vi.fn()
        disconnect = vi.fn()
      }
    )
  })
  afterEach(() => vi.unstubAllGlobals())

  it('waits for a late Markdown commit before releasing a closed row', async () => {
    vi.useFakeTimers()
    try {
      const Reply = ({ open, ready }: { open: boolean; ready: boolean }): React.JSX.Element => {
        const { content, isAnimating, reveal } = useSmoothStreamingContent('final', open)
        return (
          <AnimatedPresentationContainer
            active={isAnimating}
            contentLength={content.length}
            reveal={reveal}
          >
            {ready && content}
          </AnimatedPresentationContainer>
        )
      }
      const { container, rerender } = render(<Reply open ready={false} />)
      const shell = container.firstElementChild as HTMLElement
      rerender(<Reply open={false} ready={false} />)
      await act(async () => vi.advanceTimersByTimeAsync(200))
      await act(async () => vi.advanceTimersByTimeAsync(300))
      expect(shell.dataset.active).toBe('true')
      expect(shell.querySelector('[data-agent-markdown-presentation-mask]')).toBeNull()
      await act(async () => rerender(<Reply open={false} ready />))
      await act(async () => vi.advanceTimersByTimeAsync(32))
      expect(shell.textContent).toBe('final')
      expect(shell.dataset.active).toBe('false')
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits for the Markdown DOM commit and ignores later reflow after a same-line append', async () => {
    const block = (length: number, text: string): React.JSX.Element => (
      <AnimatedPresentationContainer active contentLength={length}>
        {text}
      </AnimatedPresentationContainer>
    )
    const { container, rerender } = render(block(0, ''))
    const shell = container.firstElementChild as HTMLElement
    const content = shell.firstElementChild as HTMLElement
    let height = 0
    content.getBoundingClientRect = () => new DOMRect(0, 0, 320, height)
    rerender(block(10, ''))
    height = 40
    await act(async () => rerender(block(10, 'first')))
    act(() => reflow())
    expect(shell.style.transition).toBe('height 480ms linear')
    expect(shell.querySelector('[data-agent-markdown-presentation-mask]')).not.toBeNull()
    await act(async () => rerender(block(15, 'first more')))
    act(() =>
      shell.dispatchEvent(
        Object.assign(new Event('transitionend', { bubbles: true }), { propertyName: 'height' })
      )
    )
    height = 80
    act(() => reflow())
    expect(shell.style.transition).toBe('none')
    expect(shell.querySelector('[data-agent-markdown-presentation-mask]')).toBeNull()
    shell.getBoundingClientRect = () => new DOMRect(0, 0, 320, 80)
    height = 101
    await act(async () => rerender(block(25, 'first more and another line')))
    expect(shell.style.height).toBe('101px')
    expect(
      shell
        .querySelector<HTMLElement>('[data-agent-markdown-presentation-mask]')
        ?.style.getPropertyValue('--reveal-start')
    ).toBe('80px')
  })

  it.each([
    [20, 480],
    [180, 480],
    [480, 1000],
    [720, 1500]
  ])('paces %i pixels in %i ms', (distance, expected) => {
    expect(revealDuration(distance)).toBe(expected)
  })

  it('limits tall blocks and measures a burst from the currently visible edge', async () => {
    const block = (text: string): React.JSX.Element => (
      <AnimatedPresentationContainer active contentLength={text.length}>
        {text}
      </AnimatedPresentationContainer>
    )
    const { container, rerender } = render(block(''))
    const shell = container.firstElementChild as HTMLElement
    const content = shell.firstElementChild as HTMLElement
    let target = 480
    content.getBoundingClientRect = () => new DOMRect(0, 0, 320, target)
    await act(async () => rerender(block('first')))
    expect(shell.style.transition).toBe('height 1000ms linear')
    // Only 120 of the first 480px have actually been painted.
    shell.getBoundingClientRect = () => new DOMRect(0, 0, 320, 120)
    // The highlighter adds a toolbar after the initial Markdown commit.
    target = 600
    act(() => reflow())
    expect(shell.style.transition).toBe('height 1000ms linear')
    target = 840
    await act(async () => rerender(block('first and second')))
    expect(shell.style.transition).toBe('height 1500ms linear')
    expect(
      shell
        .querySelector<HTMLElement>('[data-agent-markdown-presentation-mask]')
        ?.style.getPropertyValue('--reveal-start')
    ).toBe('0px')
  })

  it('bridges short gaps, cancels the fade on growth and shortens it on close', async () => {
    const close = vi.fn()
    const block = (
      text: string,
      phase: 'open' | 'draining' | 'closed' = 'open'
    ): React.JSX.Element => (
      <AnimatedPresentationContainer
        reveal={{ phase, onRevealChange: close }}
        active
        contentLength={text.length}
      >
        {text}
      </AnimatedPresentationContainer>
    )
    const { container, rerender } = render(block(''))
    const shell = container.firstElementChild as HTMLElement
    const end = (): void => {
      act(() => {
        shell.dispatchEvent(
          Object.assign(new Event('transitionend', { bubbles: true }), { propertyName: 'height' })
        )
      })
    }
    let height = 24
    shell.firstElementChild!.getBoundingClientRect = () => new DOMRect(0, 0, 320, height)
    await act(async () => rerender(block('one')))
    const mask = shell.lastElementChild as HTMLElement
    end()
    expect(mask.dataset.fade).toBe('open')
    height = 48
    await act(async () => rerender(block('one two')))
    expect(mask.dataset.fade).toBeUndefined()
    expect(shell.lastElementChild).toBe(mask)
    end()
    rerender(block('one two', 'draining'))
    expect(mask.dataset.fade).toBeUndefined()
    rerender(block('one two', 'closed'))
    expect(mask.dataset.fade).toBe('closed')
    act(() => {
      // React selects the prefixed event in jsdom builds without AnimationEvent.
      const endEvent = 'AnimationEvent' in window ? 'animationend' : 'webkitAnimationEnd'
      mask.dispatchEvent(new Event(endEvent, { bubbles: true }))
    })
    expect(close).toHaveBeenLastCalledWith(false)
    expect(mask.isConnected).toBe(false)
  })

  it('speeds up an already running reveal even if the final height is unchanged', async () => {
    const block = (text: string, sourceOpen: boolean): React.JSX.Element => (
      <AnimatedPresentationContainer
        reveal={{
          phase: sourceOpen ? 'open' : 'closed',
          remainingMs: sourceOpen ? undefined : () => 1500,
          onRevealChange: vi.fn()
        }}
        active
        contentLength={text.length}
      >
        {text}
      </AnimatedPresentationContainer>
    )
    const { container, rerender } = render(block('', true))
    const shell = container.firstElementChild as HTMLElement
    shell.firstElementChild!.getBoundingClientRect = () => new DOMRect(0, 0, 320, 4800)
    const transition = { transitionProperty: 'height', currentTime: 1000, playbackRate: 1 }
    shell.getAnimations = () => [transition as unknown as Animation]
    await act(async () => rerender(block('long', true)))
    expect(transition.playbackRate).toBe(1)
    rerender(block('long', false))
    expect(transition.playbackRate).toBeGreaterThanOrEqual(6)
  })

  it.each(['reduced motion', 'no observer'])('uses natural height for %s', (mode) => {
    if (mode === 'reduced motion') vi.stubGlobal('matchMedia', () => ({ matches: true }))
    else vi.stubGlobal('ResizeObserver', undefined)
    const { result } = renderHook(() => useAnimatedPresentationHeight(true, 10))
    expect(result.current.height).toBeUndefined()
    expect(result.current.transition).toBe('none')
    expect(result.current.maskHeight).toBe(0)
  })
})

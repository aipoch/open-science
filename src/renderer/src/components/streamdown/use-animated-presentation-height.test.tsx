// @vitest-environment jsdom
import { act, render, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AnimatedPresentationContainer } from './AnimatedPresentationContainer'
import { useAnimatedPresentationHeight } from './use-animated-presentation-height'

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
    expect(shell.style.transition).toContain('height')
    expect(shell.querySelector('[data-agent-markdown-presentation-mask]')).not.toBeNull()
    await act(async () => rerender(block(15, 'first more')))
    height = 80
    act(() => reflow())
    expect(shell.style.transition).toBe('none')
    expect(shell.querySelector('[data-agent-markdown-presentation-mask]')).toBeNull()
    height = 101
    await act(async () => rerender(block(25, 'first more and another line')))
    expect(shell.style.height).toBe('101px')
    expect(
      shell
        .querySelector<HTMLElement>('[data-agent-markdown-presentation-mask]')
        ?.style.getPropertyValue('--reveal-start')
    ).toBe('80px')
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

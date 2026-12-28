// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useHorizontalScrollFade } from './use-horizontal-scroll-fade'

const TestStrip = ({ revision = 0 }: { revision?: number }): React.JSX.Element => {
  const ref = useHorizontalScrollFade<HTMLDivElement>()
  return <div ref={ref} data-testid="strip" data-revision={revision} />
}

const ConditionalStrip = ({ visible }: { visible: boolean }): React.JSX.Element | null => {
  const ref = useHorizontalScrollFade<HTMLDivElement>()
  return visible ? <div ref={ref} data-testid="conditional-strip" /> : null
}

const setScrollGeometry = (
  element: HTMLElement,
  geometry: { clientWidth: number; scrollWidth: number; scrollLeft: number }
): void => {
  Object.defineProperties(element, {
    clientWidth: { configurable: true, value: geometry.clientWidth },
    scrollWidth: { configurable: true, value: geometry.scrollWidth },
    scrollLeft: { configurable: true, writable: true, value: geometry.scrollLeft }
  })
}

afterEach(cleanup)

describe('useHorizontalScrollFade', () => {
  it('shows only the edge that still has hidden content', () => {
    render(<TestStrip />)
    const strip = screen.getByTestId('strip')

    setScrollGeometry(strip, { clientWidth: 100, scrollWidth: 300, scrollLeft: 0 })
    fireEvent.scroll(strip)
    expect(strip.dataset.scrollFade).toBe('right')

    strip.scrollLeft = 100
    fireEvent.scroll(strip)
    expect(strip.dataset.scrollFade).toBe('both')

    strip.scrollLeft = 200
    fireEvent.scroll(strip)
    expect(strip.dataset.scrollFade).toBe('left')
  })

  it('keeps all content fully visible when the strip does not overflow', () => {
    render(<TestStrip />)
    const strip = screen.getByTestId('strip')

    setScrollGeometry(strip, { clientWidth: 300, scrollWidth: 300, scrollLeft: 0 })
    fireEvent.scroll(strip)

    expect(strip.dataset.scrollFade).toBe('none')
  })

  it('does not recreate the resize observer on unrelated rerenders', () => {
    const observe = vi.fn()
    const disconnect = vi.fn()
    const ResizeObserverStub = class {
      constructor(callback: ResizeObserverCallback) {
        void callback
      }

      observe = observe
      disconnect = disconnect
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverStub)

    const { rerender, unmount } = render(<TestStrip revision={0} />)
    rerender(<TestStrip revision={1} />)

    expect(observe).toHaveBeenCalledTimes(1)
    expect(disconnect).toHaveBeenCalledTimes(0)
    unmount()
    expect(disconnect).toHaveBeenCalledTimes(1)
  })

  it('binds the observer when the strip mounts after an initially empty render', () => {
    const observe = vi.fn()
    const ResizeObserverStub = class {
      constructor(callback: ResizeObserverCallback) {
        void callback
      }

      observe = observe

      disconnect(): void {
        // no-op
      }
    }
    vi.stubGlobal('ResizeObserver', ResizeObserverStub)

    const { rerender } = render(<ConditionalStrip visible={false} />)
    rerender(<ConditionalStrip visible />)

    expect(observe).toHaveBeenCalledTimes(1)
  })
})

it('reveals keyboard-focused controls and removes the listener when detached', () => {
  const { unmount } = render(<TestStrip />)
  const strip = screen.getByTestId('strip')
  const button = document.createElement('button')
  strip.append(button)
  const scrollIntoView = vi.fn()
  button.scrollIntoView = scrollIntoView
  const matches = vi.spyOn(button, 'matches').mockReturnValue(false)
  fireEvent.focusIn(button)
  expect(scrollIntoView).not.toHaveBeenCalled()
  matches.mockReturnValue(true)
  fireEvent.focusIn(button)
  expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' })
  unmount()
  fireEvent.focusIn(button)
  expect(scrollIntoView).toHaveBeenCalledTimes(1)
})

it('only redirects unmodified vertical wheel input on opted-in rows', () => {
  function Row(): React.JSX.Element {
    const ref = useHorizontalScrollFade<HTMLDivElement>({ wheel: true })
    return <div data-testid="row" ref={ref} />
  }
  const { unmount } = render(<Row />)
  const row = screen.getByTestId('row')
  setScrollGeometry(row, { clientWidth: 100, scrollWidth: 300, scrollLeft: 0 })
  const wheel = (options: WheelEventInit): boolean =>
    fireEvent.wheel(row, { deltaY: 40, cancelable: true, ...options })
  for (const options of [
    { ctrlKey: true },
    { metaKey: true },
    { shiftKey: true },
    { deltaX: 30 }
  ]) {
    expect(wheel(options)).toBe(true)
  }
  expect(row.scrollLeft).toBe(0)
  expect(wheel({})).toBe(false)
  expect(row.scrollLeft).toBe(40)
  unmount()
  expect(wheel({})).toBe(true)
  expect(row.scrollLeft).toBe(40)
})

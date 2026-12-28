// @vitest-environment jsdom
import { act } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import * as followScroll from './follow-notebook-scroll'
import { useFollowScrollBottom } from './use-follow-scroll-bottom'

const Harness = ({
  enabled,
  contentHeight,
  viewportKey = 'viewport',
  contentKey = 'content',
  visible = true,
  options
}: {
  enabled: boolean
  contentHeight: number
  viewportKey?: string
  contentKey?: string
  visible?: boolean
  options?: Parameters<typeof useFollowScrollBottom>[1]
}): React.JSX.Element => {
  const viewportRef = useFollowScrollBottom(enabled, options)
  if (!visible) return <></>
  return (
    <div key={viewportKey} data-testid="viewport" ref={viewportRef}>
      <div key={contentKey} data-testid="content" style={{ height: contentHeight }} />
    </div>
  )
}

const setScrollGeometry = (
  element: HTMLElement,
  geometry: { clientHeight: number; scrollHeight: number; scrollTop: number }
): void => {
  Object.defineProperties(element, {
    clientHeight: { configurable: true, value: geometry.clientHeight },
    scrollHeight: { configurable: true, value: geometry.scrollHeight },
    scrollTop: { configurable: true, writable: true, value: geometry.scrollTop }
  })
}

const stubResizeObserver = (): (() => void) => {
  const callbacks: ResizeObserverCallback[] = []
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: ResizeObserverCallback) {
        callbacks.push(callback)
      }
      observe = vi.fn()
      disconnect = vi.fn()
    }
  )
  return () => {
    for (const callback of callbacks) callback([], {} as ResizeObserver)
  }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('useFollowScrollBottom', () => {
  it('reports guarded transitions to the latest callback and resumes on explicit navigation', () => {
    const resize = stubResizeObserver()
    const previousCallback = vi.fn()
    const currentCallback = vi.fn()
    const mounted = render(
      <Harness enabled contentHeight={1000} options={{ onFollowingChange: previousCallback }} />
    )
    const viewport = screen.getByTestId('viewport')
    setScrollGeometry(viewport, { clientHeight: 400, scrollHeight: 1000, scrollTop: 0 })
    resize()
    mounted.rerender(
      <Harness enabled contentHeight={1000} options={{ onFollowingChange: currentCallback }} />
    )
    setScrollGeometry(viewport, { clientHeight: 400, scrollHeight: 1400, scrollTop: 600 })
    fireEvent.scroll(viewport)
    expect(currentCallback).not.toHaveBeenCalled()
    resize()
    viewport.scrollTop = 200
    fireEvent.scroll(viewport)
    fireEvent.scroll(viewport)
    expect(previousCallback).not.toHaveBeenCalled()
    expect(currentCallback.mock.calls).toEqual([[false]])

    mounted.rerender(
      <Harness
        enabled={false}
        contentHeight={1400}
        options={{ onFollowingChange: currentCallback, resetKey: 'navigate' }}
      />
    )
    expect(viewport.scrollTop).toBe(200)
    expect(currentCallback.mock.calls).toEqual([[false], [true]])
    mounted.rerender(
      <Harness
        enabled
        contentHeight={1400}
        options={{ onFollowingChange: currentCallback, resetKey: 'navigate' }}
      />
    )
    expect(viewport.scrollTop).toBe(1000)
    expect(currentCallback.mock.calls).toEqual([[false], [true]])
  })

  it('keeps a revealed history item in place across content resizes until the user returns to the bottom', () => {
    const resize = stubResizeObserver()
    const mounted = render(<Harness enabled contentHeight={1000} />)
    const viewport = mounted.getByTestId('viewport') as HTMLDivElement
    setScrollGeometry(viewport, { clientHeight: 400, scrollHeight: 1000, scrollTop: 600 })
    mounted.rerender(
      <Harness
        enabled
        contentHeight={1000}
        options={{ resetKey: 'old-run', followOnReset: false }}
      />
    )
    viewport.scrollTop = 100
    resize()
    expect(viewport.scrollTop).toBe(100)
    viewport.scrollTop = 600
    fireEvent.scroll(viewport)
    setScrollGeometry(viewport, { clientHeight: 400, scrollHeight: 1200, scrollTop: 600 })
    resize()
    expect(viewport.scrollTop).toBe(800)
  })

  it('keeps one observer while streamed content updates and still follows resize notifications', () => {
    const observers: { callback: ResizeObserverCallback; disconnect: ReturnType<typeof vi.fn> }[] =
      []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        disconnect = vi.fn()
        constructor(callback: ResizeObserverCallback) {
          observers.push({ callback, disconnect: this.disconnect })
        }
        observe = vi.fn()
        unobserve = vi.fn()
      }
    )
    const view = render(<Harness enabled contentHeight={1000} />)
    const viewport = screen.getByTestId('viewport')
    for (let i = 0; i < 20; i++) view.rerender(<Harness enabled contentHeight={1000 + i} />)
    expect(observers).toHaveLength(1)
    setScrollGeometry(viewport, { clientHeight: 400, scrollHeight: 1800, scrollTop: 0 })
    act(() => observers[0]!.callback([], {} as ResizeObserver))
    expect(viewport.scrollTop).toBe(1400)
    view.unmount()
    expect(observers[0]!.disconnect).toHaveBeenCalledOnce()
  })

  it('does not reread the bottom geometry for unchanged DOM targets on ordinary rerenders', () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = vi.fn()
        disconnect = vi.fn()
      }
    )
    const followBottomSpy = vi.spyOn(followScroll, 'followScrollBottomTop')
    const view = render(<Harness enabled contentHeight={1000} />)
    followBottomSpy.mockClear()

    for (let i = 0; i < 20; i++) view.rerender(<Harness enabled contentHeight={1000} />)

    expect(followBottomSpy).not.toHaveBeenCalled()
  })

  it('rebinds replaced DOM targets and cleans up when the viewport disappears', () => {
    const observers: { observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[] =
      []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = vi.fn()
        disconnect = vi.fn()
        constructor() {
          observers.push(this)
        }
      }
    )
    const view = render(<Harness enabled contentHeight={1000} />)
    view.rerender(<Harness enabled contentHeight={1000} contentKey="next-content" />)
    expect(observers).toHaveLength(2)
    expect(observers[0]!.disconnect).toHaveBeenCalledOnce()
    expect(observers[1]!.observe).toHaveBeenCalledWith(screen.getByTestId('content'))
    view.rerender(
      <Harness enabled contentHeight={1000} viewportKey="next-viewport" contentKey="next-content" />
    )
    expect(observers).toHaveLength(3)
    expect(observers[1]!.disconnect).toHaveBeenCalledOnce()
    expect(observers[2]!.observe).toHaveBeenCalledWith(screen.getByTestId('viewport'))
    view.rerender(<Harness enabled contentHeight={1000} visible={false} />)
    expect(observers[2]!.disconnect).toHaveBeenCalledOnce()
    view.unmount()
    expect(observers[2]!.disconnect).toHaveBeenCalledOnce()
  })

  it('pins new content to the bottom while following', () => {
    const notifyResize = stubResizeObserver()
    const view = render(<Harness enabled contentHeight={1000} />)
    const viewport = screen.getByTestId('viewport')
    setScrollGeometry(viewport, { clientHeight: 400, scrollHeight: 1000, scrollTop: 0 })

    view.rerender(<Harness enabled contentHeight={1000} />)
    notifyResize()
    expect(viewport.scrollTop).toBe(600)

    setScrollGeometry(viewport, { clientHeight: 400, scrollHeight: 1400, scrollTop: 600 })
    view.rerender(<Harness enabled contentHeight={1400} />)
    notifyResize()
    expect(viewport.scrollTop).toBe(1000)
  })

  it('does not mistake a delayed programmatic scroll event for user movement after content grows', () => {
    const resize = stubResizeObserver()
    render(<Harness enabled contentHeight={1000} />)
    const viewport = screen.getByTestId('viewport')
    setScrollGeometry(viewport, { clientHeight: 400, scrollHeight: 1000, scrollTop: 0 })
    resize()
    expect(viewport.scrollTop).toBe(600)
    setScrollGeometry(viewport, { clientHeight: 400, scrollHeight: 1400, scrollTop: 600 })
    fireEvent.scroll(viewport)
    resize()
    expect(viewport.scrollTop).toBe(1000)
    viewport.scrollTop = 500
    fireEvent.scroll(viewport)
    setScrollGeometry(viewport, { clientHeight: 400, scrollHeight: 1600, scrollTop: 500 })
    resize()
    expect(viewport.scrollTop).toBe(500)
  })

  it('recognizes a layout-clamped bottom before another resize and its delayed scroll event', () => {
    const resize = stubResizeObserver()
    const onFollowingChange = vi.fn()
    render(<Harness enabled contentHeight={1000} options={{ onFollowingChange }} />)
    const viewport = screen.getByTestId('viewport')
    setScrollGeometry(viewport, { clientHeight: 400, scrollHeight: 1000, scrollTop: 0 })
    resize()
    expect(viewport.scrollTop).toBe(600)
    // Removing the return-to-current control shortens content; the browser clamps to its end.
    setScrollGeometry(viewport, { clientHeight: 400, scrollHeight: 900, scrollTop: 500 })
    resize()
    setScrollGeometry(viewport, { clientHeight: 300, scrollHeight: 900, scrollTop: 500 })
    fireEvent.scroll(viewport)
    expect(onFollowingChange).not.toHaveBeenCalled()
    resize()
    expect(viewport.scrollTop).toBe(600)
  })

  it('pauses after the user leaves the bottom and resumes when they return', () => {
    const notifyResize = stubResizeObserver()
    const view = render(<Harness enabled contentHeight={1000} />)
    const viewport = screen.getByTestId('viewport')
    setScrollGeometry(viewport, { clientHeight: 400, scrollHeight: 1000, scrollTop: 0 })
    view.rerender(<Harness enabled contentHeight={1000} />)
    notifyResize()
    expect(viewport.scrollTop).toBe(600)

    viewport.scrollTop = 120
    fireEvent.scroll(viewport)

    setScrollGeometry(viewport, { clientHeight: 400, scrollHeight: 1600, scrollTop: 120 })
    view.rerender(<Harness enabled contentHeight={1600} />)
    notifyResize()
    expect(viewport.scrollTop).toBe(120)

    viewport.scrollTop = 1200
    fireEvent.scroll(viewport)

    setScrollGeometry(viewport, { clientHeight: 400, scrollHeight: 2000, scrollTop: 1200 })
    view.rerender(<Harness enabled contentHeight={2000} />)
    notifyResize()
    expect(viewport.scrollTop).toBe(1600)
  })

  it('skips geometry reads far from the bottom and resumes when the content end comes near', () => {
    stubResizeObserver()
    let report: ((far: boolean) => void) | undefined
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: IntersectionObserverCallback) {
          report = (far) =>
            callback(
              [{ isIntersecting: far } as IntersectionObserverEntry],
              {} as IntersectionObserver
            )
        }
        observe = vi.fn()
        disconnect = vi.fn()
      }
    )
    const onFollowingChange = vi.fn()
    render(<Harness enabled contentHeight={3000} options={{ onFollowingChange }} />)
    const viewport = screen.getByTestId('viewport')
    let reads = 0
    const geometry = { clientHeight: 400, scrollHeight: 3000, scrollTop: 2600 }
    for (const key of Object.keys(geometry) as (keyof typeof geometry)[]) {
      Object.defineProperty(viewport, key, {
        configurable: true,
        get: () => {
          reads++
          return geometry[key]
        },
        set: (value: number) => {
          geometry[key] = value
        }
      })
    }

    fireEvent.scroll(viewport)
    geometry.scrollTop = 200
    fireEvent.scroll(viewport)
    expect(onFollowingChange.mock.calls).toEqual([[false]])
    report?.(true)
    reads = 0
    fireEvent.scroll(viewport)
    fireEvent.scroll(viewport)
    expect(reads).toBe(0)

    geometry.scrollTop = 2600
    report?.(false)
    expect(onFollowingChange.mock.calls).toEqual([[false], [true]])
  })

  it('does not chase content while follow is disabled', () => {
    const view = render(<Harness enabled={false} contentHeight={1000} />)
    const viewport = screen.getByTestId('viewport')
    setScrollGeometry(viewport, { clientHeight: 400, scrollHeight: 1000, scrollTop: 40 })

    view.rerender(<Harness enabled={false} contentHeight={1600} />)
    setScrollGeometry(viewport, { clientHeight: 400, scrollHeight: 1600, scrollTop: 40 })
    view.rerender(<Harness enabled={false} contentHeight={1600} />)
    expect(viewport.scrollTop).toBe(40)
  })

  it('does not scroll a disabled viewport when ResizeObserver is unavailable', () => {
    vi.stubGlobal('ResizeObserver', undefined)
    const view = render(<Harness enabled contentHeight={1000} />)
    const viewport = screen.getByTestId('viewport')
    setScrollGeometry(viewport, { clientHeight: 400, scrollHeight: 1000, scrollTop: 40 })

    view.rerender(<Harness enabled={false} contentHeight={1000} />)

    expect(viewport.scrollTop).toBe(40)
  })

  it('catches up when follow is re-enabled after staying at the bottom', async () => {
    const notifyResize = stubResizeObserver()
    vi.stubGlobal(
      'requestAnimationFrame',
      (callback: FrameRequestCallback): number =>
        window.setTimeout(() => callback(performance.now()), 0) as unknown as number
    )
    vi.stubGlobal('cancelAnimationFrame', (frameId: number): void => {
      window.clearTimeout(frameId)
    })

    const view = render(<Harness enabled contentHeight={1000} />)
    const viewport = screen.getByTestId('viewport')
    setScrollGeometry(viewport, { clientHeight: 400, scrollHeight: 1000, scrollTop: 0 })
    view.rerender(<Harness enabled contentHeight={1000} />)
    notifyResize()
    expect(viewport.scrollTop).toBe(600)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    view.rerender(<Harness enabled={false} contentHeight={1000} />)
    setScrollGeometry(viewport, { clientHeight: 400, scrollHeight: 1800, scrollTop: 600 })
    view.rerender(<Harness enabled={false} contentHeight={1800} />)
    expect(viewport.scrollTop).toBe(600)

    view.rerender(<Harness enabled contentHeight={1800} />)
    expect(viewport.scrollTop).toBe(1400)
  })
})

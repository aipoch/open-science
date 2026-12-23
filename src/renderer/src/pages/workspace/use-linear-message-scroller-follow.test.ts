// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import { animateViewportToEnd } from './use-linear-message-scroller-follow'

describe('animateViewportToEnd', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('moves toward the bottom with linear progress and reaches the exact target', () => {
    let now = 0
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal('performance', { now: () => now })
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.push(callback)
      return frames.length
    })
    vi.stubGlobal('cancelAnimationFrame', vi.fn())

    const viewport = document.createElement('div')
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 200 },
      scrollHeight: { configurable: true, value: 1_200 },
      scrollTop: { configurable: true, writable: true, value: 0 }
    })

    const cancel = animateViewportToEnd(viewport)
    expect(viewport.scrollTop).toBe(0)
    expect(frames).toHaveLength(1)

    now = 700
    frames.shift()!(now)
    expect(viewport.scrollTop).toBe(70)
    expect(frames).toHaveLength(1)

    Object.defineProperty(viewport, 'scrollHeight', { value: 1400 })
    now = 1_400
    frames.shift()!(now)
    expect(viewport.scrollTop).toBe(140)
    now = 10_000
    frames.shift()!(now)
    expect(viewport.scrollTop).toBe(1_000)
    expect(frames).toHaveLength(1)
    now = 12_000
    frames.shift()!(now)
    expect(viewport.scrollTop).toBe(1_200)
    expect(frames).toHaveLength(0)
    cancel()
  })

  it('never pulls a reader back after they jump down to the end', () => {
    let step: FrameRequestCallback
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      step = callback
      return 1
    })
    const viewport = document.createElement('div')
    Object.defineProperties(viewport, {
      clientHeight: { value: 200 },
      scrollHeight: { value: 1200 }
    })
    animateViewportToEnd(viewport)
    viewport.scrollTop = 1000
    step!(performance.now() + 16)
    expect(viewport.scrollTop).toBe(1000)
  })

  it('cancels pending frames without changing the current position', () => {
    const frames: FrameRequestCallback[] = []
    const cancelFrame = vi.fn()
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.push(callback)
      return 42
    })
    vi.stubGlobal('cancelAnimationFrame', cancelFrame)

    const viewport = document.createElement('div')
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 100 },
      scrollHeight: { configurable: true, value: 500 },
      scrollTop: { configurable: true, writable: true, value: 40 }
    })

    const cancel = animateViewportToEnd(viewport)
    cancel()

    expect(cancelFrame).toHaveBeenCalledWith(42)
    expect(viewport.scrollTop).toBe(40)
  })
})

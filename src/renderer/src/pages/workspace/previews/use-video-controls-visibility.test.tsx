// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useVideoControlsVisibility } from './use-video-controls-visibility'

function Harness({ playing, held }: { playing: boolean; held: boolean }): React.JSX.Element {
  const { visible, reveal } = useVideoControlsVisibility(playing, held)
  return <button onClick={reveal} data-visible={visible} />
}

describe('video controls visibility', () => {
  let container: HTMLDivElement
  let root: Root
  let render: (playing: boolean, held?: boolean) => void

  beforeEach(() => {
    vi.useFakeTimers()
    container = document.createElement('div')
    root = createRoot(container)
    render = (playing, held = false) => act(() => root.render(<Harness {...{ playing, held }} />))
  })

  afterEach(() => {
    act(() => root.unmount())
    expect(vi.getTimerCount()).toBe(0)
    vi.useRealTimers()
  })

  const advance = (ms: number): void => act(() => void vi.advanceTimersByTime(ms))

  it('hides after exactly three seconds and restarts on activity', () => {
    render(true)
    advance(2_999)
    expect(container.firstElementChild?.getAttribute('data-visible')).toBe('true')
    advance(1)
    expect(container.firstElementChild?.getAttribute('data-visible')).toBe('false')
    act(() => container.querySelector('button')?.click())
    advance(2_999)
    expect(container.firstElementChild?.getAttribute('data-visible')).toBe('true')
    advance(1)
    expect(container.firstElementChild?.getAttribute('data-visible')).toBe('false')
  })

  it('holds while paused or interacting and starts a full interval on release', () => {
    render(false)
    advance(10_000)
    expect(container.firstElementChild?.getAttribute('data-visible')).toBe('true')
    render(true)
    advance(2_999)
    render(true, true)
    advance(10_000)
    expect(container.firstElementChild?.getAttribute('data-visible')).toBe('true')
    render(true)
    advance(2_999)
    expect(container.firstElementChild?.getAttribute('data-visible')).toBe('true')
    advance(1)
    expect(container.firstElementChild?.getAttribute('data-visible')).toBe('false')
    render(false)
    expect(container.firstElementChild?.getAttribute('data-visible')).toBe('true')
  })
})

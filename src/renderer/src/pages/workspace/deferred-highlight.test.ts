// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { scheduleIdleHighlight } from './deferred-highlight'

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('scheduleIdleHighlight', () => {
  it('runs queued work one task per idle turn', () => {
    const order: string[] = []
    scheduleIdleHighlight(() => order.push('a'))
    scheduleIdleHighlight(() => order.push('b'))

    vi.advanceTimersByTime(1)
    expect(order).toEqual(['a'])
    vi.advanceTimersByTime(1)
    expect(order).toEqual(['a', 'b'])
  })

  it('waits until scrolling has been quiet and skips cancelled rows', () => {
    const ran: string[] = []
    const scroller = document.createElement('div')
    document.body.append(scroller)

    // Queue first: the scroll listener is installed by the first scheduled task.
    const cancel = scheduleIdleHighlight(() => ran.push('scrolled-away'))
    scheduleIdleHighlight(() => ran.push('visible'))
    scroller.dispatchEvent(new Event('scroll'))
    vi.advanceTimersByTime(100)
    expect(ran).toEqual([])

    cancel()
    vi.advanceTimersByTime(100)
    expect(ran).toEqual(['visible'])
    scroller.remove()
  })
})

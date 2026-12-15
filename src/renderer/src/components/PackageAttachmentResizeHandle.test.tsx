// @vitest-environment jsdom
import { fireEvent } from '@testing-library/dom'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { PackageAttachmentResizeHandle } from './PackageAttachmentResizeHandle'

it('uses the measured height for keyboard steps and stops responding after touch cancellation', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const onResize = vi.fn()
  const onDragChange = vi.fn()
  try {
    await act(async () =>
      root.render(
        <PackageAttachmentResizeHandle
          controls="list"
          min={40}
          max={240}
          height={120}
          step={24}
          getHeight={() => 114}
          onResize={onResize}
          onDragChange={onDragChange}
        />
      )
    )
    const handle = container.querySelector<HTMLElement>('[role="separator"]')!
    handle.setPointerCapture = vi.fn()
    expect(handle.getAttribute('aria-controls')).toBe('list')
    await act(async () => fireEvent.keyDown(handle, { key: 'ArrowDown' }))
    expect(onResize).toHaveBeenLastCalledWith(138)
    const dispatch = (type: string, clientY: number): void => {
      const event = new Event(type, { bubbles: true })
      Object.assign(event, {
        pointerId: 2,
        isPrimary: true,
        pointerType: 'touch',
        button: 0,
        clientY
      })
      fireEvent(handle, event)
    }
    act(() => dispatch('pointerdown', 30))
    expect(handle.setPointerCapture).toHaveBeenCalledWith(2)
    expect(onDragChange).toHaveBeenLastCalledWith(handle)
    act(() => dispatch('pointermove', 50))
    expect(onResize).toHaveBeenLastCalledWith(134)
    act(() => dispatch('pointercancel', 50))
    expect(onDragChange).toHaveBeenLastCalledWith(null)
    act(() => dispatch('pointermove', 80))
    expect(onResize).toHaveBeenCalledTimes(2)
  } finally {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})

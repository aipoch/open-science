// @vitest-environment jsdom
import { act, type JSX } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { emptyWorkspaceTabs } from '@/stores/workspace-tabs-store'
import { useTabPresentation } from './workspace-tab-presentation'

it('supplies a tab drag image with rounded corners', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const setDragImage = vi.fn((image: HTMLElement) => getComputedStyle(image))
  function Tab(): JSX.Element {
    const presentation = useTabPresentation('project', emptyWorkspaceTabs, {
      conversation: { strip: null, body: null },
      preview: { strip: null, body: null }
    })
    return (
      <button draggable onDragStart={(event) => presentation.start('session:chat', event)}>
        Conversation tab
      </button>
    )
  }
  try {
    await act(async () => root.render(<Tab />))
    const drag = new MouseEvent('dragstart', { bubbles: true })
    Object.defineProperty(drag, 'dataTransfer', { value: { setData: vi.fn(), setDragImage } })
    await act(async () => host.querySelector('button')!.dispatchEvent(drag))
    expect(setDragImage).toHaveBeenCalledTimes(1)
    const style = setDragImage.mock.results[0].value as CSSStyleDeclaration
    // A rounded clip or a radius with overflow clipping can shape the drag snapshot.
    const clipRadii = style.clipPath.split(/\bround\s+/)[1]?.match(/var\([^)]+\)|[\d.]+/g) ?? []
    const roundedClip =
      clipRadii.length > 0 &&
      clipRadii.every((radius) => radius.startsWith('var(') || parseFloat(radius) > 0)
    const boxRadii = style.borderRadius
      ? style.borderRadius.split(/\s*\/\s*|\s+/)
      : [
          style.borderTopLeftRadius,
          style.borderTopRightRadius,
          style.borderBottomRightRadius,
          style.borderBottomLeftRadius
        ]
    const roundedBox =
      ['hidden', 'clip'].includes(style.overflow) &&
      boxRadii.every((radius) => parseFloat(radius) > 0)
    expect(roundedClip || roundedBox).toBe(true)
  } finally {
    await act(async () => root.unmount())
    setDragImage.mock.calls[0]?.[0].remove()
    host.remove()
  }
})

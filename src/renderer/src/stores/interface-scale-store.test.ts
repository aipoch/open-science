// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  INTERFACE_SCALE_SHORTCUT_EVENT,
  type InterfaceScaleShortcut
} from '../../../shared/interface-scale'

describe('interface scale shortcut routing', () => {
  let sendShortcut: (shortcut: InterfaceScaleShortcut) => void
  let setZoomFactor: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.resetModules()
    localStorage.clear()
    setZoomFactor = vi.fn(async () => undefined)
    window.api = {
      window: {
        setZoomFactor,
        onInterfaceScaleShortcutIntent: (listener: (shortcut: InterfaceScaleShortcut) => void) => {
          sendShortcut = listener
          return () => undefined
        }
      }
    } as unknown as Window['api']
  })

  it('falls back to interface scaling when no local surface consumes the intent', async () => {
    const { useInterfaceScaleStore } = await import('./interface-scale-store')

    sendShortcut('increase')
    await vi.waitFor(() => expect(setZoomFactor).toHaveBeenCalledWith(1.1))
    expect(useInterfaceScaleStore.getState().scale).toBe(1.1)
  })

  it('lets a focused local surface consume the intent without changing interface scale', async () => {
    const { useInterfaceScaleStore } = await import('./interface-scale-store')
    const surface = document.createElement('div')
    const child = document.createElement('button')
    surface.append(child)
    document.body.append(surface)
    child.focus()
    surface.addEventListener(INTERFACE_SCALE_SHORTCUT_EVENT, (event) => {
      event.preventDefault()
    })

    sendShortcut('increase')
    await Promise.resolve()
    expect(setZoomFactor).not.toHaveBeenCalled()
    expect(useInterfaceScaleStore.getState().scale).toBe(1)
    surface.remove()
  })
})

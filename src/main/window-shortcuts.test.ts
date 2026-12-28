import { beforeEach, describe, expect, it, vi } from 'vitest'

const { watchWindowShortcuts } = vi.hoisted(() => ({
  watchWindowShortcuts: vi.fn()
}))

vi.mock('@electron-toolkit/utils', () => ({
  optimizer: {
    watchWindowShortcuts
  }
}))

import type { App, Input } from 'electron'
import { dispatchInterfaceScaleShortcut, installWindowShortcuts } from './window-shortcuts'
import { markInterfaceScaleShortcutReady } from './interface-scale-shortcut-readiness'

describe('installWindowShortcuts', () => {
  let appOnSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.restoreAllMocks()
    appOnSpy = vi.fn()
    watchWindowShortcuts.mockReset()
  })

  it('registers a browser-window-created listener that forwards windows with zoom enabled', () => {
    installWindowShortcuts({ on: appOnSpy } as unknown as App)

    expect(appOnSpy).toHaveBeenCalledTimes(1)
    expect(appOnSpy).toHaveBeenCalledWith('browser-window-created', expect.any(Function))

    const handler = appOnSpy.mock.calls[0]![1] as (event: unknown, window: unknown) => void
    const fakeWindow = { id: 42, webContents: { on: vi.fn() } }
    handler(null, fakeWindow)

    expect(watchWindowShortcuts).toHaveBeenCalledTimes(1)
    expect(watchWindowShortcuts).toHaveBeenCalledWith(fakeWindow, { zoom: true })
  })

  it('preserves caller-supplied non-zoom options while still forcing zoom on', () => {
    installWindowShortcuts({ on: appOnSpy } as unknown as App, { escToCloseWindow: true })

    const handler = appOnSpy.mock.calls[0]![1] as (event: unknown, window: unknown) => void
    handler(null, { webContents: { on: vi.fn() } })

    expect(watchWindowShortcuts).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ escToCloseWindow: true, zoom: true })
    )
  })

  const createShortcut = (
    platform: NodeJS.Platform = 'win32',
    isMainWindow: (window: unknown) => boolean = () => true
  ): {
    webContents: Record<'on' | 'getZoomFactor' | 'setZoomFactor' | 'send', ReturnType<typeof vi.fn>>
    dispatch: (overrides?: Partial<Input>) => { preventDefault: ReturnType<typeof vi.fn> }
  } => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
    installWindowShortcuts({ on: appOnSpy } as unknown as App, undefined, isMainWindow)
    const webContents = {
      on: vi.fn(),
      getZoomFactor: vi.fn(() => 1),
      setZoomFactor: vi.fn(),
      send: vi.fn()
    }
    appOnSpy.mock.calls[0]![1](null, { webContents })
    markInterfaceScaleShortcutReady(webContents as never)
    const dispatch = (
      overrides: Partial<Input> = {}
    ): { preventDefault: ReturnType<typeof vi.fn> } => {
      const event = { preventDefault: vi.fn() }
      webContents.on.mock.calls[0]?.[1](event, {
        type: 'keyDown',
        key: '=',
        code: 'Equal',
        control: true,
        shift: false,
        alt: false,
        meta: false,
        ...overrides
      })
      return event
    }
    return { webContents, dispatch }
  }

  it.each([
    { key: '=', code: 'Equal' },
    { key: '+', code: 'NumpadAdd' }
  ])('forwards the Windows alias $code as a scale intent', (input) => {
    const { webContents, dispatch } = createShortcut()
    expect(dispatch(input).preventDefault).toHaveBeenCalledOnce()
    expect(webContents.setZoomFactor).not.toHaveBeenCalled()
    expect(webContents.send).toHaveBeenCalledExactlyOnceWith(
      'shortcut:interface-scale-intent',
      'increase'
    )
  })

  it('forwards decrease and reset as scale intents', () => {
    const { webContents, dispatch } = createShortcut()

    expect(dispatch({ key: '-', code: 'Minus' }).preventDefault).toHaveBeenCalledOnce()
    expect(webContents.setZoomFactor).not.toHaveBeenCalled()
    expect(webContents.send).toHaveBeenCalledWith('shortcut:interface-scale-intent', 'decrease')

    expect(dispatch({ key: '0', code: 'Digit0' }).preventDefault).toHaveBeenCalledOnce()
    expect(webContents.setZoomFactor).not.toHaveBeenCalled()
    expect(webContents.send).toHaveBeenLastCalledWith('shortcut:interface-scale-intent', 'reset')
  })

  it('keeps the main-process fallback before renderer readiness', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    installWindowShortcuts({ on: appOnSpy } as unknown as App)
    const webContents = {
      on: vi.fn(),
      getZoomFactor: vi.fn(() => 1),
      setZoomFactor: vi.fn(),
      send: vi.fn()
    }
    appOnSpy.mock.calls[0]![1](null, { webContents })
    const dispatch = webContents.on.mock.calls[0]![1]
    const event = { preventDefault: vi.fn() }
    dispatch(event, {
      type: 'keyDown',
      key: '=',
      code: 'Equal',
      control: true,
      shift: false,
      alt: false,
      meta: false
    })
    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(webContents.setZoomFactor).toHaveBeenCalledWith(1.1)
    expect(webContents.send).toHaveBeenCalledWith('shortcut:interface-scale', 1.1)
  })

  it('dispatches ready-renderer shortcuts as intents', () => {
    const webContents = {
      getZoomFactor: vi.fn(() => 1),
      setZoomFactor: vi.fn(),
      send: vi.fn()
    }

    markInterfaceScaleShortcutReady(webContents as never)
    dispatchInterfaceScaleShortcut(webContents as never, 'increase')

    expect(webContents.setZoomFactor).not.toHaveBeenCalled()
    expect(webContents.send).toHaveBeenCalledExactlyOnceWith(
      'shortcut:interface-scale-intent',
      'increase'
    )
  })

  it('falls back to main-process zoom before renderer readiness', () => {
    const webContents = {
      getZoomFactor: vi.fn(() => 1),
      setZoomFactor: vi.fn(),
      send: vi.fn()
    }

    dispatchInterfaceScaleShortcut(webContents as never, 'decrease')

    expect(webContents.setZoomFactor).toHaveBeenCalledWith(0.9)
    expect(webContents.send).toHaveBeenCalledWith('shortcut:interface-scale', 0.9)
    expect(webContents.send).not.toHaveBeenCalledWith('shortcut:interface-scale-intent', 'decrease')
  })

  it.each([
    { isMainFrame: false, isSameDocument: false },
    { isMainFrame: true, isSameDocument: true }
  ])('keeps shortcut routing for navigation within the current document: %o', (navigation) => {
    const { webContents, dispatch } = createShortcut()
    const listener = (name: string): ((details?: typeof navigation) => void) | undefined =>
      webContents.on.mock.calls.find(([event]) => event === name)?.[1]

    listener('did-start-loading')?.()
    listener('did-start-navigation')?.(navigation)
    dispatch()

    expect(webContents.setZoomFactor).not.toHaveBeenCalled()
    expect(webContents.send).toHaveBeenCalledExactlyOnceWith(
      'shortcut:interface-scale-intent',
      'increase'
    )
  })

  it('clears renderer readiness when a new top-level document navigation starts', () => {
    const { webContents, dispatch } = createShortcut('win32')
    const didStartNavigation = webContents.on.mock.calls.find(
      ([eventName]) => eventName === 'did-start-navigation'
    )?.[1]

    didStartNavigation?.({ isMainFrame: true, isSameDocument: false })

    dispatch({ key: '=', code: 'Equal' })
    expect(webContents.setZoomFactor).toHaveBeenCalledWith(1.1)
    expect(webContents.send).not.toHaveBeenCalledWith('shortcut:interface-scale-intent', 'increase')
  })

  it.each(['unresponsive', 'render-process-gone'] as const)(
    'uses the main-process fallback after renderer %s',
    (eventName) => {
      const { webContents, dispatch } = createShortcut('win32')
      const lifecycleHandler = webContents.on.mock.calls.find(
        ([registeredEvent]) => registeredEvent === eventName
      )?.[1]

      lifecycleHandler?.()
      const event = dispatch({ key: '=', code: 'Equal' })

      expect(event.preventDefault).toHaveBeenCalledOnce()
      expect(webContents.setZoomFactor).toHaveBeenCalledWith(1.1)
      expect(webContents.send).toHaveBeenCalledWith('shortcut:interface-scale', 1.1)
      expect(webContents.send).not.toHaveBeenCalledWith(
        'shortcut:interface-scale-intent',
        'increase'
      )
    }
  )

  it('restores intent dispatch only after the renderer announces readiness again', () => {
    const { webContents, dispatch } = createShortcut('win32')
    const unavailable = webContents.on.mock.calls.find(
      ([registeredEvent]) => registeredEvent === 'unresponsive'
    )?.[1]

    unavailable?.()
    dispatch({ key: '=', code: 'Equal' })
    expect(webContents.setZoomFactor).toHaveBeenCalledWith(1.1)

    markInterfaceScaleShortcutReady(webContents as never)
    dispatch({ key: '=', code: 'Equal' })
    expect(webContents.send).toHaveBeenLastCalledWith('shortcut:interface-scale-intent', 'increase')
  })

  it('restores intent dispatch after a ready renderer becomes responsive again', () => {
    const { webContents, dispatch } = createShortcut('win32')
    const unresponsive = webContents.on.mock.calls.find(
      ([registeredEvent]) => registeredEvent === 'unresponsive'
    )?.[1]
    const responsive = webContents.on.mock.calls.find(
      ([registeredEvent]) => registeredEvent === 'responsive'
    )?.[1]

    unresponsive?.()
    dispatch({ key: '=', code: 'Equal' })
    expect(webContents.setZoomFactor).toHaveBeenCalledWith(1.1)

    responsive?.()
    dispatch({ key: '=', code: 'Equal' })
    expect(webContents.send).toHaveBeenLastCalledWith('shortcut:interface-scale-intent', 'increase')
  })

  it.each([
    { type: 'keyUp' },
    { control: false },
    { alt: true },
    { key: '-' },
    { key: '0', code: 'Key0' },
    { key: 'Process' }
  ] satisfies Partial<Input>[])('leaves native chords and unrelated input alone: %j', (input) => {
    const { webContents, dispatch } = createShortcut()
    expect(dispatch(input).preventDefault).not.toHaveBeenCalled()
    expect(webContents.setZoomFactor).not.toHaveBeenCalled()
  })

  it.each(['win32', 'linux'] as const)(
    'does not treat the meta key as a zoom modifier on %s',
    (platform) => {
      const { webContents, dispatch } = createShortcut(platform)
      expect(dispatch({ control: false, meta: true }).preventDefault).not.toHaveBeenCalled()
      expect(webContents.setZoomFactor).not.toHaveBeenCalled()
    }
  )

  it('uses the meta key as the zoom modifier on macOS', () => {
    const { webContents, dispatch } = createShortcut('darwin')
    expect(dispatch({ control: false, meta: true }).preventDefault).toHaveBeenCalledOnce()
    expect(webContents.setZoomFactor).not.toHaveBeenCalled()
    expect(webContents.send).toHaveBeenCalledExactlyOnceWith(
      'shortcut:interface-scale-intent',
      'increase'
    )
  })

  it.each(['darwin', 'linux'] as const)('handles shared shortcuts on %s', (platform) => {
    const { webContents } = createShortcut(platform)
    expect(webContents.on).toHaveBeenCalledWith('before-input-event', expect.any(Function))
  })

  it('leaves secondary windows on native zoom behavior', () => {
    const { webContents, dispatch } = createShortcut('win32', () => false)
    expect(dispatch({ key: '=', code: 'Equal' }).preventDefault).not.toHaveBeenCalled()
    expect(webContents.setZoomFactor).not.toHaveBeenCalled()
  })

  it('preserves F11 fullscreen on Windows after removing the native menu bar', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    installWindowShortcuts({ on: appOnSpy } as unknown as App)
    const fakeWindow = {
      webContents: { on: vi.fn() },
      isFullScreen: vi.fn(() => false),
      setFullScreen: vi.fn()
    }
    appOnSpy.mock.calls[0][1](null, fakeWindow)
    const dispatch = fakeWindow.webContents.on.mock.calls[0][1]
    const event = { preventDefault: vi.fn() }
    dispatch(event, { type: 'keyDown', key: 'F11' })
    expect(event.preventDefault).toHaveBeenCalledOnce()
    expect(fakeWindow.setFullScreen).toHaveBeenCalledWith(true)
    fakeWindow.isFullScreen.mockReturnValue(true)
    dispatch(event, { type: 'keyDown', key: 'F11' })
    expect(fakeWindow.setFullScreen).toHaveBeenLastCalledWith(false)
    dispatch(event, { type: 'keyDown', key: 'F11', shift: true })
    expect(fakeWindow.setFullScreen).toHaveBeenCalledTimes(2)
  })
})

import { describe, expect, it, vi } from 'vitest'

// Capture ipcMain.handle registrations so the handler can be invoked directly.
const handlers = new Map<string, (...args: unknown[]) => unknown>()

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler)
    }
  },
  shell: { openExternal: vi.fn() },
  systemPreferences: { getMediaAccessStatus: vi.fn(), askForMediaAccess: vi.fn() },
  BrowserWindow: {}
}))

const { registerFindOverlayRepositioner, unregisterFindOverlayRepositioner } =
  await import('./find-overlay-registry')
vi.mock('./dictation/windows', () => ({
  isDictationWindow: (sender: { trusted?: boolean }) => sender.trusted === true
}))

const { registerWindowIpcHandlers, registerWindowZoomIpcHandler, registerMicrophoneIpcHandlers } =
  await import('./window-ipc')
const { WINDOW_CLOSE_CHANNEL } = await import('../shared/window-controls')
const READY_CHANNEL = 'window:interface-scale-shortcut-ready'
const ZOOM_CHANNEL = 'window:set-zoom-factor'

const invoke = (sender: unknown): unknown => handlers.get(WINDOW_CLOSE_CHANNEL)!({ sender })

describe('window IPC handler', () => {
  it('registers the close channel', () => {
    handlers.clear()
    registerWindowIpcHandlers()
    expect(handlers.has(WINDOW_CLOSE_CHANNEL)).toBe(true)
    expect(handlers.has(ZOOM_CHANNEL)).toBe(true)
    expect(handlers.has(READY_CHANNEL)).toBe(true)
  })

  it('registers readiness when the production zoom entry point is used', () => {
    handlers.clear()
    registerWindowZoomIpcHandler()

    expect(handlers.has(READY_CHANNEL)).toBe(true)
  })

  it('records renderer readiness for keyboard shortcut fallback', async () => {
    handlers.clear()
    const sender = {}
    registerWindowIpcHandlers()
    handlers.get(READY_CHANNEL)!({ sender })

    const { isInterfaceScaleShortcutReady } = await import('./interface-scale-shortcut-readiness')
    expect(isInterfaceScaleShortcutReady(sender as never)).toBe(true)
  })

  it('prompts only for an undetermined request from the dictation main frame', async () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    try {
      const { systemPreferences, shell } = await import('electron')
      registerMicrophoneIpcHandlers()
      const sender = { mainFrame: {}, trusted: true }
      const event = { sender, senderFrame: sender.mainFrame }
      const access = handlers.get('window:microphone-access')!
      const settings = handlers.get('window:open-microphone-settings')!
      vi.mocked(systemPreferences.getMediaAccessStatus).mockReturnValue('not-determined')
      vi.mocked(systemPreferences.askForMediaAccess).mockResolvedValue(true)
      expect(await access(event, false)).toBe('not-determined')
      await expect(access({ ...event, senderFrame: {} }, true)).rejects.toThrow()
      expect(systemPreferences.askForMediaAccess).not.toHaveBeenCalled()
      expect(await access(event, true)).toBe('granted')
      vi.mocked(systemPreferences.getMediaAccessStatus).mockReturnValue('denied')
      expect(await access(event, true)).toBe('denied')
      expect(systemPreferences.askForMediaAccess).toHaveBeenCalledExactlyOnceWith('microphone')
      await settings(event)
      expect(shell.openExternal).toHaveBeenCalledExactlyOnceWith(
        'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'
      )
    } finally {
      platform.mockRestore()
    }
  })

  it('closes the window that owns the invoking web contents', () => {
    handlers.clear()
    const close = vi.fn()
    const sender = {}
    const resolveWindow = vi.fn().mockReturnValue({ close })
    registerWindowIpcHandlers({ resolveWindow })

    invoke(sender)

    expect(resolveWindow).toHaveBeenCalledWith(sender)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('no-ops when the sender has no owning window', () => {
    handlers.clear()
    registerWindowIpcHandlers({ resolveWindow: () => null })

    expect(() => invoke({})).not.toThrow()
  })

  it('sets an allowed zoom factor on the owning window and repositions its find overlay', () => {
    handlers.clear()
    const setZoomFactor = vi.fn()
    const reposition = vi.fn()
    const webContents = { getZoomFactor: () => 1, setZoomFactor }
    registerFindOverlayRepositioner(webContents, reposition)
    const sender = {}
    const resolveWindow = vi.fn().mockReturnValue({
      close: vi.fn(),
      webContents
    })
    registerWindowIpcHandlers({ resolveWindow })

    try {
      handlers.get(ZOOM_CHANNEL)!({ sender }, 1.25)
    } finally {
      unregisterFindOverlayRepositioner(webContents)
    }

    expect(setZoomFactor).toHaveBeenCalledWith(1.25)
    expect(reposition).toHaveBeenCalledOnce()
  })

  it('avoids resetting an already matching zoom factor', () => {
    handlers.clear()
    const setZoomFactor = vi.fn()
    registerWindowIpcHandlers({
      resolveWindow: () => ({
        close: vi.fn(),
        webContents: { getZoomFactor: () => 1, setZoomFactor }
      })
    })

    handlers.get(ZOOM_CHANNEL)!({ sender: {} }, 1)

    expect(setZoomFactor).not.toHaveBeenCalled()
  })

  it('rejects zoom factors outside the shared allow-list', () => {
    handlers.clear()
    const setZoomFactor = vi.fn()
    registerWindowIpcHandlers({
      resolveWindow: () => ({ close: vi.fn(), webContents: { setZoomFactor } })
    })

    handlers.get(ZOOM_CHANNEL)!({ sender: {} }, 1.2)

    expect(setZoomFactor).not.toHaveBeenCalled()
  })
})

const { configureIpcHandlerRegistry } = await import('./ipc-handler-registry')
configureIpcHandlerRegistry((await import('electron')).ipcMain)

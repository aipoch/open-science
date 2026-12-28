// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RemoteAccessMode, RemoteAccessSnapshot } from '../../../../shared/remote-access'
import { fireEvent, within } from '@testing-library/react'
import { RemoteControlPanel } from '../settings/RemoteControlPanel'
import { ConnectMobilePanel, ConnectMobileWindow } from './ConnectMobileWindow'

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const snapshotFor = (mode: RemoteAccessMode): RemoteAccessSnapshot => ({
  canManage: true,
  canManagePairing: true,
  mode,
  enabled: mode !== 'off',
  lifecycle: mode === 'off' ? 'disabled' : 'running',
  remoteIt: { installed: false, loggedIn: false, registered: false },
  pendingRequests: [],
  trustedBrowsers: []
})

const mount = async (
  mode: RemoteAccessMode,
  view = <ConnectMobilePanel embedded />,
  getSnapshot = vi.fn(async () => snapshotFor(mode))
): Promise<{
  setMode: ReturnType<typeof vi.fn>
  changed: () => void
  getSnapshot: typeof getSnapshot
}> => {
  const setMode = vi.fn(async ({ mode: next }: { mode: RemoteAccessMode }) => snapshotFor(next))
  let changed = (): void => undefined
  vi.stubGlobal('api', {
    remoteAccess: {
      getSnapshot,
      probe: async () => snapshotFor(mode),
      onChanged: (listener: () => void) => {
        changed = listener
        return () => undefined
      },
      setMode
    }
  })
  await act(async () => root.render(view))
  return { setMode, changed, getSnapshot }
}

describe('ConnectMobilePanel mode switch', () => {
  it.each(['off', 'lan', 'pinggy', 'remoteit', 'remoteit-public'] as const)(
    'does not change the %s mode on open',
    async (mode) => {
      const { setMode } = await mount(mode)
      expect(setMode).not.toHaveBeenCalled()
    }
  )

  it('offers Off, WiFi, and Internet with Off selected by default', async () => {
    await mount('off')
    const radios = [...container.querySelectorAll('[role="radio"]')]
    expect(radios.map((radio) => radio.textContent)).toEqual(['Off', 'WiFi', 'Internet'])
    expect(radios.map((radio) => radio.getAttribute('aria-checked'))).toEqual([
      'true',
      'false',
      'false'
    ])
  })

  it('turns remote access off from the Off option', async () => {
    const { setMode } = await mount('lan')
    const off = container.querySelector<HTMLButtonElement>('[role="radio"]')
    await act(async () => off?.click())
    expect(setMode).toHaveBeenCalledWith({ mode: 'off' })
  })
})

describe('Remote access across both settings sections', () => {
  it.each([
    ['off', 'Remote access is off'],
    ['lan', 'WiFi access is on'],
    ['pinggy', 'Internet access is on (Pinggy)'],
    ['remoteit', 'App access is on'],
    ['remoteit-public', 'Browser access is on']
  ] as const)('reports the confirmed %s route without changing it', async (mode, status) => {
    const { setMode } = await mount(mode, <RemoteControlPanel />)
    expect(container.querySelectorAll('[role="radiogroup"]')).toHaveLength(2)
    expect(setMode).not.toHaveBeenCalled()
    if (mode !== 'off') {
      expect(container.textContent).not.toContain('Remote access is off')
      expect(container.textContent).not.toContain('Remote access is paused')
    }
    expect(within(container).getByTestId('remote-access-status').textContent).toBe(status)
    const checked = within(container).getAllByRole('radio', { checked: true })
    expect(checked).toHaveLength(mode === 'off' ? 2 : 1)
  })

  it('explores Remote.it options without activating them, then updates both sections together', async () => {
    const { setMode } = await mount('off', <RemoteControlPanel />)
    const group = within(container).getByRole('radiogroup', { name: 'Remote access mode' })
    const [off, app] = within(group).getAllByRole('radio')
    act(() => off.focus())
    act(() => {
      expect(fireEvent.keyDown(off, { key: 'ArrowRight' })).toBe(false)
    })
    expect(document.activeElement).toBe(app)
    expect(setMode).not.toHaveBeenCalled()
    await act(async () => {
      fireEvent.keyDown(app, { key: 'Enter' })
    })
    expect(setMode).toHaveBeenCalledExactlyOnceWith({ mode: 'remoteit' })
    expect(container.textContent).not.toContain('Remote access is off')
    expect(document.activeElement).toBe(app)
  })

  it.each(['settings', 'window'])(
    'ignores a stale LAN response after turning off in %s',
    async (surface) => {
      const pending = Promise.withResolvers<RemoteAccessSnapshot>()
      const view = surface === 'settings' ? <RemoteControlPanel /> : <ConnectMobileWindow />
      const { changed, getSnapshot, setMode } = await mount('lan', view)
      getSnapshot.mockReturnValueOnce(pending.promise)
      await act(async () => changed())
      const group = within(container).getByRole('radiogroup', { name: 'Connection mode' })
      const off = within(group).getByRole('radio', { name: 'Off' })
      await act(async () => off.click())
      expect(setMode).toHaveBeenCalledExactlyOnceWith({ mode: 'off' })
      expect(off.getAttribute('aria-checked')).toBe('true')
      await act(async () => pending.resolve(snapshotFor('lan')))
      expect(off.getAttribute('aria-checked')).toBe('true')
      if (surface === 'settings') {
        expect(within(container).getByTestId('remote-access-status').textContent).toBe(
          'Remote access is off'
        )
      }
    }
  )
})

describe('ConnectMobileWindow', () => {
  it.each([
    ['remoteit', 'App access is on'],
    ['remoteit-public', 'Browser access is on']
  ] as const)('identifies %s without checking Off', async (mode, status) => {
    await mount(mode, <ConnectMobileWindow />)
    expect(container.textContent).not.toContain('Remote access is off')
    expect(container.textContent).toContain(status)
    expect(within(container).queryByRole('radio', { checked: true })).toBeNull()
  })

  it('waits for the first snapshot before reporting a mode', async () => {
    const pending = Promise.withResolvers<RemoteAccessSnapshot>()
    await mount(
      'off',
      <ConnectMobileWindow />,
      vi.fn(() => pending.promise)
    )
    expect(container.textContent).not.toContain('Remote access is off')
    expect(container.textContent).toContain('Loading remote access…')
    expect(
      within(container)
        .getAllByRole('radio')
        .every((radio) => radio.matches(':disabled'))
    ).toBe(true)
    await act(async () => pending.resolve(snapshotFor('lan')))
    expect(within(container).getByRole('radio', { checked: true }).textContent).toBe('WiFi')
  })

  it('keeps read-only controls disabled and hides the pairing link without desktop access', async () => {
    const read = vi.fn(async () => ({
      ...snapshotFor('lan'),
      canManage: false,
      canManagePairing: false,
      connectedDevices: [
        {
          id: 'device',
          browser: 'Safari',
          platform: 'iOS',
          createdAt: 1,
          lastSeenAt: 2,
          expiresAt: 3
        }
      ],
      offer: { url: 'https://example.invalid/demo', expiresAt: Date.now() + 60000 },
      lan: { addresses: ['192.0.2.1', '192.0.2.2'] }
    }))
    const { setMode } = await mount('lan', <ConnectMobileWindow />, read)
    expect(container.querySelector('button:enabled,select:enabled')).toBeNull()
    expect(within(container).queryByRole('textbox')).toBeNull()
    expect(setMode).not.toHaveBeenCalled()
  })

  it('wraps keyboard focus without switching routes until explicitly activated', async () => {
    const { setMode } = await mount('off', <ConnectMobileWindow />)
    const radios = within(container).getAllByRole('radio')
    act(() => radios[0].focus())
    for (const [key, index] of [
      ['ArrowRight', 1],
      ['ArrowDown', 2],
      ['ArrowRight', 0],
      ['ArrowLeft', 2],
      ['ArrowUp', 1]
    ] as const) {
      await act(async () => {
        fireEvent.keyDown(document.activeElement!, { key })
      })
      expect(document.activeElement).toBe(radios[index])
      expect(radios.filter((radio) => radio.tabIndex === 0)).toEqual([radios[index]])
    }
    expect(setMode).not.toHaveBeenCalled()
    expect(radios[0].getAttribute('aria-checked')).toBe('true')
    await act(async () => radios[1].click())
    expect(setMode).toHaveBeenCalledExactlyOnceWith({ mode: 'lan' })
    expect(radios[1].getAttribute('aria-checked')).toBe('true')
  })

  it.each(['missing', 'denied'])(
    'offers manual copying when clipboard access is %s',
    async (reason) => {
      const url = 'https://example.invalid/demo'
      const read = vi.fn(async () => ({
        ...snapshotFor('lan'),
        offer: { url, expiresAt: Date.now() + 60000 }
      }))
      const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
      const writeText = vi
        .fn()
        .mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'))
        .mockResolvedValue(undefined)
      const clipboard = { writeText }
      const install = (value?: typeof clipboard): void => {
        Object.defineProperty(navigator, 'clipboard', { value, configurable: true })
      }
      try {
        install(reason === 'missing' ? undefined : clipboard)
        await mount('lan', <ConnectMobileWindow />, read)
        const copy = within(container).getByRole('button', { name: 'Copy link' })
        await act(async () => copy.click())
        expect(within(container).getByRole('alert').textContent).toMatch(/copy.*manually/i)
        const link = within(container).getByRole('textbox') as HTMLInputElement
        expect(link.readOnly).toBe(true)
        expect(link.value).toBe(url)
        install(clipboard)
        writeText.mockReset().mockResolvedValue(undefined)
        await act(async () => copy.click())
        expect(writeText).toHaveBeenCalledWith(url)
        expect(within(container).queryByRole('alert')).toBeNull()
      } finally {
        if (previous) Object.defineProperty(navigator, 'clipboard', previous)
        else Reflect.deleteProperty(navigator, 'clipboard')
      }
    }
  )
})

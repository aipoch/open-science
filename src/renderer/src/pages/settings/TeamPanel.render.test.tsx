// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18next } from '@/i18n'
import type { TeamView } from '../../../../shared/team'
import { createInitialSettingsState, useSettingsStore } from '@/stores/settings-store'
import { TeamPanel } from './TeamPanel'

let container: HTMLDivElement
let root: Root

const settingsApi = {
  labSetServer: vi.fn(),
  labCheck: vi.fn(),
  labBeginLogin: vi.fn(),
  labWaitLogin: vi.fn(),
  labCancelLogin: vi.fn(),
  labRefresh: vi.fn(),
  labLogout: vi.fn()
}

const renderPanel = async (team: TeamView | undefined): Promise<void> => {
  useSettingsStore.setState({ ...createInitialSettingsState(), team })
  await act(async () => root.render(<TeamPanel />))
}

const buttonWithText = (label: string): HTMLButtonElement | undefined =>
  [...container.querySelectorAll('button')].find((button) => button.textContent === label)

const changeInput = (value: string): void => {
  const input = container.querySelector('input[aria-label="team server address"]')
  expect(input).toBeInstanceOf(HTMLInputElement)
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input!.dispatchEvent(new Event('input', { bubbles: true }))
}

const click = async (label: string): Promise<void> => {
  const button = buttonWithText(label)
  expect(button, label).toBeDefined()
  await act(async () => button!.click())
}

beforeEach(async () => {
  vi.clearAllMocks()
  await i18next.changeLanguage('en')
  settingsApi.labSetServer.mockResolvedValue({ state: 'signedOut' })
  settingsApi.labCheck.mockResolvedValue({ state: 'signedOut' })
  settingsApi.labBeginLogin.mockResolvedValue({
    authorizationUrl: 'https://lab.example.com/sign-in',
    expiresAt: Date.now() + 60_000
  })
  settingsApi.labWaitLogin.mockResolvedValue({ state: 'authenticated' })
  settingsApi.labCancelLogin.mockResolvedValue({ state: 'signedOut' })
  settingsApi.labRefresh.mockResolvedValue({ state: 'authenticated' })
  settingsApi.labLogout.mockResolvedValue({ state: 'signedOut' })
  window.api = { settings: settingsApi } as unknown as Window['api']
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.documentElement.removeAttribute('data-open-science-web-events')
  document.documentElement.removeAttribute('data-open-science-web-caller-location')
  delete (window as unknown as { api?: unknown }).api
  vi.unstubAllGlobals()
})

describe('Team settings panel', () => {
  it.each(['local', 'remote'])(
    'limits team actions to local callers on %s Web',
    async (location) => {
      document.documentElement.setAttribute('data-open-science-web-events', 'true')
      document.documentElement.setAttribute('data-open-science-web-caller-location', location)
      await renderPanel({ state: 'signedOut', serverUrl: 'https://lab.example.com' })
      if (location === 'remote') {
        expect(container.querySelector('input')).toBeNull()
        expect(container.querySelector('button')).toBeNull()
      } else {
        expect(container.querySelector('input')?.value).toBe('https://lab.example.com')
        expect(buttonWithText('Sign in with browser')?.disabled).toBe(false)
        await click('Test connection')
        expect(settingsApi.labCheck).toHaveBeenCalledWith({ serverUrl: 'https://lab.example.com' })
      }
      expect(settingsApi.labBeginLogin).not.toHaveBeenCalled()
    }
  )

  it('renders the unconfigured state without calling the API', async () => {
    await renderPanel({ state: 'unconfigured' })

    expect(container.querySelector('[data-settings-anchor="team.connection"]')).not.toBeNull()
    expect(container.textContent).toContain('Not configured')
    expect(container.textContent).toContain('Enter a team server address.')
    for (const method of Object.values(settingsApi)) expect(method).not.toHaveBeenCalled()
  })

  it.each(['desktop', 'web'])(
    'starts sign-in on %s and waits for the browser callback',
    async (surface) => {
      if (surface === 'web') {
        document.documentElement.setAttribute('data-open-science-web-events', 'true')
        document.documentElement.setAttribute('data-open-science-web-caller-location', 'local')
      }
      let resolveWait: ((view: TeamView) => void) | undefined
      settingsApi.labWaitLogin.mockImplementation(
        () =>
          new Promise<TeamView>((resolve) => {
            resolveWait = resolve
          })
      )
      await renderPanel({ state: 'signedOut', serverUrl: 'https://lab.example.com' })

      expect(container.textContent).toContain('Not signed in')
      await click('Sign in with browser')

      expect(settingsApi.labBeginLogin).toHaveBeenCalledTimes(1)
      expect(settingsApi.labWaitLogin).toHaveBeenCalledTimes(1)
      expect(container.textContent).toContain('Waiting for browser confirmation…')
      expect(container.querySelector('a')?.textContent).toBe(
        surface === 'web' ? 'Open the sign-in page' : 'Open the sign-in page again'
      )
      const link = container.querySelector('a')
      expect(link?.getAttribute('href')).toBe('https://lab.example.com/sign-in')
      expect(link?.getAttribute('target')).toBe('_blank')
      expect(link?.getAttribute('rel')).toBe('noreferrer')

      await act(async () => resolveWait?.({ state: 'authenticated' }))
    }
  )

  it('shows the signed-in account, device, and models', async () => {
    await renderPanel({
      state: 'authenticated',
      accountName: 'Ada Lovelace',
      deviceName: 'MacBook Pro',
      modelCount: 4,
      models: [
        {
          id: 'team:model-a',
          name: 'Model A',
          protocols: ['messages'],
          streaming: true,
          pricing: { multiplier: 0.22, free: false }
        },
        {
          id: 'team:model-b',
          name: 'Model B',
          protocols: ['responses', 'gemini', 'chat-completions'],
          streaming: false,
          pricing: { multiplier: 0, free: true }
        },
        {
          id: 'team:model-c',
          name: 'Model C',
          protocols: ['responses'],
          streaming: true,
          pricing: { multiplier: 0.0001, free: false }
        },
        { id: 'team:legacy', name: 'Legacy Model', protocols: ['responses'], streaming: true }
      ]
    })

    expect(container.textContent).toContain('Signed in as Ada Lovelace')
    expect(container.textContent).toContain('Device: MacBook Pro')
    expect(container.textContent).toContain('Model A')
    expect(container.textContent).toContain('Anthropic Messages')
    expect(container.textContent).toContain('Model B')
    expect(container.textContent).toContain('Responses')
    expect(container.textContent).toContain('Non-streaming')
    const rows = container.querySelectorAll('li')
    expect(rows[0]?.textContent).toContain('0.22x')
    expect(rows[1]?.textContent).toContain('Free')
    expect(rows[1]?.textContent).toContain('Responses · Gemini · Chat Completions')
    expect(rows[2]?.textContent).toContain('0.0001x')
    expect(rows[3]?.textContent).toBe('Legacy ModelResponses')
  })

  it('shows available points, organization balance, and the remaining member allowance', async () => {
    await renderPanel({
      state: 'authenticated',
      usage: {
        organizationBalance: 1_850,
        memberAllowance: { limit: 200, remaining: 155.125 },
        availablePoints: 155.125
      }
    })

    const points = container.querySelector('[data-settings-anchor="team.usage"]')
    expect([...points!.querySelectorAll('dt')].map((node) => node.textContent)).toEqual([
      'Available points',
      'team points balance',
      'Remaining member allowance'
    ])
    expect([...points!.querySelectorAll('dd')].map((node) => node.textContent)).toEqual([
      '155.125',
      '1,850',
      '155.125 / 200'
    ])
    await click('Refresh models')
    expect(settingsApi.labRefresh).toHaveBeenCalledTimes(1)
  })

  it('shows an unlimited member allowance alongside the available points', async () => {
    await renderPanel({
      state: 'authenticated',
      usage: { organizationBalance: -0.005, memberAllowance: null, availablePoints: 0 }
    })
    expect([...container.querySelectorAll('dl dd')].map((node) => node.textContent)).toEqual([
      '0',
      '-0.005',
      'Unlimited'
    ])
  })

  it('shows that points are unavailable after a failed request', async () => {
    await renderPanel({ state: 'authenticated', usage: null })

    expect(container.textContent).toContain('Could not load team points.')
    expect(buttonWithText('Refresh models')).toBeDefined()
  })

  it('shows the blocked reason and retries the connection check', async () => {
    await renderPanel({
      state: 'blocked',
      serverUrl: 'https://lab.example.com',
      error: { code: 'seat-required' }
    })

    expect(container.textContent).toContain('team access blocked')
    expect(container.textContent).toContain('A team seat is required for this account.')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'A team seat is required for this account.'
    )

    await click('Retry')
    expect(settingsApi.labCheck).toHaveBeenCalledTimes(1)
  })

  it('tests the draft address without saving the deployment', async () => {
    await renderPanel({ state: 'signedOut', serverUrl: 'https://lab.example.com' })
    const input = container.querySelector('input[aria-label="team server address"]')
    expect(input).toBeInstanceOf(HTMLInputElement)
    changeInput('https://draft.example.com')

    await click('Test connection')
    expect(settingsApi.labCheck).toHaveBeenCalledWith({ serverUrl: 'https://draft.example.com' })
    expect(settingsApi.labSetServer).not.toHaveBeenCalled()
    expect(container.textContent).toContain('team server address is reachable.')
  })

  it.each([
    [
      'network',
      'Could not connect to the team server. Check the server address and your network connection, then try again.'
    ],
    ['timeout', 'The team server took too long to respond. Check your connection and try again.'],
    [
      'server-error',
      'The team server returned an error. Try again shortly. If the problem persists, contact your team administrator.'
    ],
    [
      'invalid-response',
      'The team server returned an unexpected response. Check the server address or ask your team administrator to verify the service.'
    ]
  ] as const)('explains a connection failure with code %s', async (code, message) => {
    await renderPanel({
      state: 'unreachable',
      serverUrl: 'https://team.example.com',
      error: { code }
    })

    expect(container.querySelector('[role="status"]')?.textContent).toBe('Connection failed')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(message)

    await renderPanel({ state: 'signedOut', serverUrl: 'https://team.example.com' })
    changeInput('https://draft.example.com')
    settingsApi.labCheck.mockResolvedValueOnce({ state: 'unreachable', error: { code } })
    await click('Test connection')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(message)
  })

  it('fills the saved address when it arrives after the panel mounted', async () => {
    await renderPanel({ state: 'unconfigured' })
    expect(container.querySelector('input[aria-label="team server address"]')).toHaveProperty(
      'value',
      ''
    )
    await renderPanel({ state: 'signedOut', serverUrl: 'https://late.example.com' })
    expect(container.querySelector('input[aria-label="team server address"]')).toHaveProperty(
      'value',
      'https://late.example.com'
    )
  })

  it('does not show a success result for an empty draft address', async () => {
    await renderPanel({ state: 'signedOut', serverUrl: 'https://lab.example.com' })
    settingsApi.labCheck.mockResolvedValueOnce({
      state: 'signedOut',
      error: { code: 'server-url-missing' }
    })
    changeInput('')

    await click('Test connection')
    expect(settingsApi.labCheck).toHaveBeenCalledWith({ serverUrl: '' })
    expect(container.textContent).not.toContain('team server address is reachable.')
  })

  it('drops a probe error when the input changes while it is in flight', async () => {
    await renderPanel({ state: 'signedOut', serverUrl: 'https://lab.example.com' })
    let rejectCheck: ((error: unknown) => void) | undefined
    settingsApi.labCheck.mockImplementation(
      () =>
        new Promise<TeamView>((_resolve, reject) => {
          rejectCheck = reject
        })
    )
    const button = buttonWithText('Test connection')
    await act(async () => button!.click())
    changeInput('https://other.example.com')
    await act(async () => rejectCheck?.(new Error('local config read failed')))
    expect(container.textContent).not.toContain('Could not complete the team request. Try again.')
  })

  it('drops a probe result when the input changes while it is in flight', async () => {
    await renderPanel({ state: 'signedOut', serverUrl: 'https://lab.example.com' })
    let resolveCheck: ((view: TeamView) => void) | undefined
    settingsApi.labCheck.mockImplementation(
      () =>
        new Promise<TeamView>((resolve) => {
          resolveCheck = resolve
        })
    )
    const button = buttonWithText('Test connection')
    await act(async () => button!.click())
    changeInput('https://other.example.com')
    await act(async () => resolveCheck?.({ state: 'signedOut' }))
    expect(container.textContent).not.toContain('team server address is reachable.')
  })

  it('shows the browser wait state and cancels the attempt', async () => {
    await renderPanel({ state: 'signingIn', serverUrl: 'https://lab.example.com' })

    expect(container.textContent).toContain('Waiting for browser confirmation…')
    settingsApi.labCancelLogin.mockImplementationOnce(async () => {
      const view = { state: 'signedOut', serverUrl: 'https://lab.example.com' } satisfies TeamView
      useSettingsStore.setState({ team: view })
      return view
    })
    await click('Cancel sign-in')
    expect(settingsApi.labCancelLogin).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(buttonWithText('Sign in with browser'))
  })

  it('keeps another tab’s pending sign-in when the observing panel closes', async () => {
    await renderPanel({ state: 'signingIn', serverUrl: 'https://lab.example.com' })
    await act(async () => root.render(null))
    expect(settingsApi.labCancelLogin).not.toHaveBeenCalled()
  })

  it('never opens a blocking alert or dialog', async () => {
    const alert = vi.fn()
    vi.stubGlobal('alert', alert)
    await renderPanel({ state: 'signedOut', serverUrl: 'https://lab.example.com' })

    await click('Sign in with browser')

    expect(alert).not.toHaveBeenCalled()
    expect(document.querySelector('[role="dialog"], [role="alertdialog"]')).toBeNull()
  })
})

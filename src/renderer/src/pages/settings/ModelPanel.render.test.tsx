// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { within } from '@testing-library/react'
import { i18next } from '@/i18n'
import type { LocalModelCapability, LocalModelSnapshot } from '../../../../shared/local-models'
import { ModelPanel } from './ModelPanel'

let container: HTMLDivElement
let root: Root
let snapshot: LocalModelSnapshot
let ocrSnapshot: LocalModelSnapshot
const api = {
  getSnapshot: vi.fn(async (capability?: LocalModelCapability) =>
    capability === 'ocr' || capability === 'research-narration' ? ocrSnapshot : snapshot
  ),
  install: vi.fn(
    async () => (snapshot = { ...snapshot, availability: 'installing', hasFiles: true })
  ),
  cancel: vi.fn(
    async () =>
      (snapshot = {
        ...snapshot,
        availability: snapshot.installedRevision ? 'ready' : 'notInstalled'
      })
  ),
  remove: vi.fn(async () => (snapshot = { ...snapshot, hasFiles: false }))
}
const Harness = ({ initialLocal = true }: { initialLocal?: boolean }): React.JSX.Element => {
  const [local, setLocal] = useState(initialLocal)
  return (
    <ModelPanel local={local} onChange={setLocal}>
      <div data-testid="providers" />
    </ModelPanel>
  )
}
const click = async (label: string): Promise<void> => {
  const button = [...document.querySelectorAll('button')].find(
    (element) => element.textContent === label
  )
  expect(button, label).toBeDefined()
  await act(async () => button!.click())
}
beforeEach(async () => {
  vi.clearAllMocks()
  await i18next.changeLanguage('en')
  snapshot = {
    availability: 'notInstalled',
    recommendedRevision: 'v1',
    downloadBytes: 100,
    installedBytes: 0,
    transferredBytes: 0,
    updateAvailable: false,
    hasFiles: false,
    inUse: false
  }
  ocrSnapshot = { ...snapshot }
  vi.stubGlobal('api', { localModels: api })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.documentElement.removeAttribute('data-open-science-web-events')
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
describe('model settings A tabs', () => {
  it('lets the local browser download the base speech model from Local capabilities', async () => {
    document.documentElement.setAttribute('data-open-science-web-events', '')
    vi.stubGlobal('api', { localModels: { ...api, transcribe: vi.fn() } })
    await act(async () => root.render(<Harness />))

    const voiceCard = [...container.querySelectorAll('[data-slot="local-model-card"]')].find(
      (card) => card.textContent?.includes('Offline voice input')
    )
    expect(voiceCard?.textContent).toContain('Not installed')
    const install = [...(voiceCard?.querySelectorAll('button') ?? [])].find(
      (button) => button.textContent === 'Install'
    )
    expect(install).toBeDefined()
    await act(async () => install!.click())
    expect(api.install).toHaveBeenCalledExactlyOnceWith('speech-recognition')
    expect(voiceCard?.textContent).toContain('Downloading…')
    expect(api.getSnapshot).not.toHaveBeenCalledWith('speech-recognition-whisper')
  })

  it('uses the shared update progress display for speed, percentage and reconnecting', async () => {
    vi.useFakeTimers()
    snapshot = {
      ...snapshot,
      availability: 'installing',
      transferredBytes: 50,
      downloadProgress: {
        phase: 'downloading',
        transferred: 50,
        total: 100,
        percent: 50,
        bytesPerSecond: 2 * 1024 * 1024,
        attempt: 1
      }
    }
    await act(async () => root.render(<Harness />))
    expect(container.textContent).toContain('2.0 MB/s')
    expect(container.textContent).toContain('50%')
    expect(container.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe(
      '50'
    )
    snapshot = {
      ...snapshot,
      downloadProgress: {
        ...snapshot.downloadProgress!,
        phase: 'reconnecting',
        bytesPerSecond: 0,
        attempt: 2
      }
    }
    await act(async () => vi.advanceTimersByTimeAsync(750))
    expect(container.textContent).toContain('Connection lost, resuming… (attempt 2)')
    expect(container.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe(
      '50'
    )
    await click('Cancel download')
    expect(api.cancel).toHaveBeenCalledWith()
    expect(container.querySelector('[role="progressbar"]')).toBeNull()
  })
  it('prevents removal while in use and updates an already-open confirmation', async () => {
    vi.useFakeTimers()
    snapshot = { ...snapshot, availability: 'ready', installedRevision: 'v1', hasFiles: true }
    await act(async () => root.render(<Harness />))
    await click('Uninstall')
    snapshot = { ...snapshot, inUse: true }
    // Remounting is unnecessary: exercise the panel's existing polling subscription.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500)
    })
    expect(container.textContent).toContain(
      'Model in use. Removal is available when parsing finishes.'
    )
    for (const label of ['Uninstall', 'Remove']) {
      const button = [...document.querySelectorAll('button')].find(
        (entry) => entry.textContent === label
      )!
      expect(button.disabled).toBe(true)
      await act(async () => button.click())
    }
    expect(api.remove).not.toHaveBeenCalled()
    snapshot = { ...snapshot, inUse: false }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500)
    })
    await click('Remove')
    expect(api.remove).toHaveBeenCalledOnce()
  })
  it('preserves Conversation models as the default without requesting local models', async () => {
    await act(async () => root.render(<Harness initialLocal={false} />))
    expect(container.querySelector('[data-testid="providers"]')).not.toBeNull()
    expect(api.getSnapshot).not.toHaveBeenCalled()
    const tab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (element) => element.textContent === 'Local capabilities'
    )!
    await act(async () =>
      tab.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    )
    expect(await api.getSnapshot.mock.results[0]?.value).toEqual(snapshot)
    expect(container.textContent).toContain('PDF figures and tables')
    expect(container.textContent).toContain('Local speech model (Kokoro)')
    expect(container.textContent).toContain(
      'Installing the local model does not change the selected voice.'
    )
    expect(container.querySelectorAll('[data-slot="local-model-card"]')).toHaveLength(3)
    expect(api.getSnapshot).not.toHaveBeenCalledWith('video-export')
  })
  it('installs, cancels and removes retained partial files only after confirmation', async () => {
    await act(async () => root.render(<Harness />))
    expect(container.querySelector('details')).toBeNull()
    expect(container.textContent).not.toContain('Model updates')
    expect(container.textContent).not.toContain('Manual update')
    expect(container.textContent).not.toContain('Update available')
    expect([...container.querySelectorAll('dt')].map((entry) => entry.textContent)).toEqual([
      'Model source',
      'Version'
    ])
    await click('Install')
    expect(api.install).toHaveBeenCalledOnce()
    expect(container.querySelector('[role="progressbar"]')).not.toBeNull()
    await click('Cancel download')
    expect(api.cancel).toHaveBeenCalledOnce()
    await click('Uninstall')
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull()
    expect(api.remove).not.toHaveBeenCalled()
    await click('Remove')
    expect(api.remove).toHaveBeenCalledOnce()
    expect(container.textContent).not.toContain('Uninstall')
  })
  it('offers a compatible update in its card and preserves the installed version on cancellation', async () => {
    snapshot = {
      ...snapshot,
      availability: 'ready',
      installedRevision: 'v0',
      installedBytes: 80,
      hasFiles: true,
      updateAvailable: true
    }
    await act(async () => root.render(<Harness />))
    expect(container.textContent).toContain('Update available')
    expect([...container.querySelectorAll('dt')].map((entry) => entry.textContent)).toEqual([
      'Model source',
      'Installed version',
      'New version',
      'Download size'
    ])
    expect(api.install).not.toHaveBeenCalled()
    await click('Update')
    expect(api.install).toHaveBeenCalledOnce()
    expect(container.textContent).toContain('The installed version remains available')
    await click('Cancel download')
    expect(container.textContent).toContain('Update available')
    expect(container.textContent).toContain('v0')
    expect(api.remove).not.toHaveBeenCalled()
  })
  it('does not offer an update when the installed version is current', async () => {
    snapshot = { ...snapshot, availability: 'ready', installedRevision: 'v1', hasFiles: true }
    await act(async () => root.render(<Harness />))
    expect(container.textContent).not.toContain('Update available')
    expect(container.textContent).not.toContain('Model updates')
    expect([...container.querySelectorAll('dt')].map((entry) => entry.textContent)).toEqual([
      'Model source',
      'Installed version'
    ])
    expect(
      [...container.querySelectorAll('dd')].filter((entry) => entry.textContent === 'v1')
    ).toHaveLength(1)
    expect([...container.querySelectorAll('button')].map((button) => button.textContent)).toContain(
      'Uninstall'
    )
    expect(
      [...container.querySelectorAll('button')].map((button) => button.textContent)
    ).not.toContain('Update')
    expect(api.install).not.toHaveBeenCalled()
  })
})

describe('Kokoro voice packages', () => {
  const renderPacks = async (language: 'zh' | 'en' = 'zh', focus = false): Promise<void> => {
    vi.stubGlobal('api', {
      localModels: api,
      settings: {
        getSpeechModels: async () => ({
          services: [],
          defaultLocalLanguage: language,
          availableLocalLanguages: ['en', 'zh', 'ja', 'es', 'fr']
        })
      }
    })
    await act(async () =>
      root.render(
        <ModelPanel
          local
          view={{ kind: 'local-models', focus: focus ? 'research-narration' : undefined }}
          onChange={vi.fn()}
        >
          {null}
        </ModelPanel>
      )
    )
  }
  const pack = (name: string): HTMLElement => within(container).getByRole('group', { name })

  it('shows both installation states in one card with one shared note and no automatic action', async () => {
    ocrSnapshot = {
      ...snapshot,
      availability: 'ready',
      installedRevision: 'v1',
      installedBytes: 140 * 1024 ** 2,
      hasFiles: true
    }
    await renderPacks()
    const basic = pack('Basic voices'),
      chinese = pack('Chinese voice')
    const card = basic.closest('[data-slot="local-model-card"]')!
    expect(chinese.closest('[data-slot="local-model-card"]')).toBe(card)
    expect(card.querySelectorAll('h3')).toHaveLength(1)
    expect(
      within(container).getAllByText(
        'Installing the local model does not change the selected voice.'
      )
    ).toHaveLength(1)
    expect(basic.textContent).toContain('English, Japanese, Spanish, and French')
    expect(basic.textContent).toContain('140.0 MiB')
    expect(within(basic).getByRole('status').textContent).toBe('Installed')
    expect(within(chinese).getByRole('status').textContent).toBe('Not installed')
    expect(card.querySelectorAll('button')).toHaveLength(2)
    expect(api.install).not.toHaveBeenCalled()
    expect(api.remove).not.toHaveBeenCalled()
    await act(async () => within(chinese).getByRole('button', { name: 'Install' }).click())
    expect(api.install).toHaveBeenCalledExactlyOnceWith('kokoro-zh')
    expect(within(chinese).getByRole('progressbar')).toBeDefined()
    expect(within(basic).queryByRole('progressbar')).toBeNull()
    await act(async () => within(chinese).getByRole('button', { name: 'Cancel download' }).click())
    expect(api.cancel).toHaveBeenCalledExactlyOnceWith('kokoro-zh')
    await act(async () => within(basic).getByRole('button', { name: 'Uninstall' }).click())
    expect(api.remove).toHaveBeenCalledExactlyOnceWith('research-narration')
  })

  it('offers cleanup for cancelled downloads and uninstall for failed updates on the correct package', async () => {
    ocrSnapshot = {
      ...snapshot,
      availability: 'ready',
      installedRevision: 'old',
      hasFiles: true,
      updateAvailable: true,
      error: 'download'
    }
    snapshot = { ...snapshot, availability: 'notInstalled', hasFiles: true }
    await renderPacks()
    const basic = within(pack('Basic voices')),
      chinese = within(pack('Chinese voice'))
    expect(basic.getByRole('button', { name: 'Retry' })).toBeDefined()
    expect(chinese.getByRole('button', { name: 'Install' })).toBeDefined()
    await act(async () => chinese.getByRole('button', { name: 'Remove' }).click())
    await act(async () => basic.getByRole('button', { name: 'Uninstall' }).click())
    expect(api.remove.mock.calls).toEqual([['kokoro-zh'], ['research-narration']])
    expect(api.install).not.toHaveBeenCalled()
  })

  it('keeps a download error on its own row and never cancels another download', async () => {
    ocrSnapshot = { ...snapshot, availability: 'installing', transferredBytes: 50 }
    snapshot = { ...snapshot, availability: 'error', error: 'integrity' }
    await renderPacks('en')
    const basic = pack('Basic voices'),
      chinese = pack('Chinese voice')
    expect(within(basic).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50')
    expect(basic.textContent).not.toContain('Model verification failed')
    expect(chinese.textContent).toContain('Model verification failed')
    await act(async () => within(chinese).getByRole('button', { name: 'Retry' }).click())
    expect(api.install).toHaveBeenCalledExactlyOnceWith('kokoro-zh')
    expect(api.cancel).not.toHaveBeenCalled()
    await act(async () => within(basic).getByRole('button', { name: 'Cancel download' }).click())
    expect(api.cancel).toHaveBeenCalledExactlyOnceWith('research-narration')
    expect(within(chinese).getByRole('button', { name: 'Cancel download' })).toBeDefined()
  })

  it.each([
    ['zh', 'Chinese voice'],
    ['en', 'Basic voices']
  ] as const)(
    'focuses only the %s default when opened from speech settings',
    async (language, expected) => {
      vi.useFakeTimers()
      vi.stubGlobal(
        'ResizeObserver',
        class {
          observe = vi.fn()
          disconnect = vi.fn()
        }
      )
      await renderPacks(language, true)
      const target = pack(expected)
      target.scrollIntoView = vi.fn()
      await act(async () => vi.advanceTimersByTimeAsync(32))
      expect(document.activeElement).toBe(target)
      expect(target.scrollIntoView).toHaveBeenCalledWith({ block: 'center' })
      expect(
        container.querySelectorAll('[data-slot="local-narration-row"][tabindex]')
      ).toHaveLength(1)
      expect(api.install).not.toHaveBeenCalled()
    }
  )
})

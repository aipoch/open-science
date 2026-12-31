// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18next } from '@/i18n'
import type { LocalModelCapability, LocalModelSnapshot } from '../../../../shared/local-models'
import { ModelPanel, type ModelView } from './ModelPanel'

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
const Harness = ({
  initialLocal = true,
  view
}: {
  initialLocal?: boolean
  view?: ModelView
}): React.JSX.Element => {
  const [local, setLocal] = useState(initialLocal)
  return (
    <ModelPanel local={local} view={view} onChange={setLocal}>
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
    expect(container.textContent).toContain('Installing it does not change the selected voice.')
    expect(container.querySelectorAll('[data-slot="local-model-card"]')).toHaveLength(3)
    expect(api.getSnapshot).not.toHaveBeenCalledWith('video-export')
  })
  it('highlights the OCR card when local settings are opened for OCR installation', async () => {
    await act(async () => root.render(<Harness view={{ kind: 'local-models', focus: 'ocr' }} />))

    const ocrCard = [...container.querySelectorAll('[data-slot="local-model-card"]')].find((card) =>
      card.textContent?.includes('Text recognition (OCR)')
    )
    expect(ocrCard?.getAttribute('data-ocr-focus')).toBe('true')
    expect(ocrCard?.className).toContain('ring-2')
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

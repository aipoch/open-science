// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { LocalNarrationControl } from './local-narration-control'
import type { LocalModelSnapshot } from '../../../shared/local-models'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { readDictationLanguage, rememberDictationLanguage } from '../lib/dictation-language'

it.each([
  ['speech-recognition', undefined, false],
  ['speech-recognition-whisper', 'download', false],
  ['speech-recognition', undefined, true],
  ['speech-recognition-whisper', 'incompatible', false]
] as const)(
  'handles uninstall alongside maintenance for %s (error=%s, inUse=%s)',
  async (capability, error, inUse) => {
    const previous = window.api
    const ready: LocalModelSnapshot = {
      availability: 'ready',
      installedRevision: 'v1',
      recommendedRevision: 'v2',
      installedBytes: 1,
      downloadBytes: 1,
      transferredBytes: 0,
      updateAvailable: true,
      hasFiles: true,
      inUse,
      error
    }
    const empty: LocalModelSnapshot = {
      ...ready,
      availability: 'notInstalled',
      installedRevision: undefined,
      hasFiles: false,
      installedBytes: 0,
      inUse: false,
      updateAvailable: false,
      error: undefined
    }
    const remove = vi.fn(async () => empty),
      install = vi.fn()
    window.api = {
      ...previous,
      localModels: {
        getSnapshot: async (target) => (target === capability ? ready : empty),
        remove,
        install,
        cancel: vi.fn(),
        setOcrLanguages: vi.fn()
      }
    }
    try {
      render(<LocalNarrationControl capability={capability} baseReady />)
      await screen.findByRole('button', { name: error ? 'Retry' : 'Update' })
      if (error === 'incompatible') {
        expect(screen.queryByRole('button', { name: /^(Remove|Uninstall)$/ })).toBeNull()
      } else {
        const button = await screen.findByRole<HTMLButtonElement>('button', { name: 'Uninstall' })
        expect(button.disabled).toBe(inUse)
        fireEvent.click(button)
        if (!inUse) await waitFor(() => expect(remove).toHaveBeenCalledExactlyOnceWith(capability))
      }
      if (inUse || error === 'incompatible') expect(remove).not.toHaveBeenCalled()
      expect(install).not.toHaveBeenCalled()
    } finally {
      cleanup()
      localStorage.removeItem('open-science-dictation-language')
      window.api = previous
    }
  }
)

it.each(['notInstalled', 'error', 'ready', 'installing'] as const)(
  'allows explicit offline fallback with a %s extension',
  async (availability) => {
    const previous = window.api
    const api = {
      getSnapshot: vi.fn(async () => ({
        availability,
        recommendedRevision: 'v2',
        installedRevision: availability === 'ready' ? 'v1' : undefined,
        updateAvailable: availability === 'ready',
        error: availability === 'error' ? ('integrity' as const) : undefined,
        hasFiles: availability !== 'notInstalled',
        downloadBytes: 1,
        installedBytes: 0,
        inUse: false,
        transferredBytes: 0
      })),
      install: vi.fn(),
      cancel: vi.fn(),
      remove: vi.fn(),
      setOcrLanguages: vi.fn()
    }
    window.api = { ...previous, localModels: api }
    try {
      rememberDictationLanguage('es')
      render(<LocalNarrationControl capability="speech-recognition-whisper" baseReady />)
      const fallback = await screen.findByRole('button', { name: 'Automatic' })
      expect(readDictationLanguage()).toBe('es')
      fireEvent.click(fallback)
      expect(readDictationLanguage()).toBe('auto')
      expect(api.install).not.toHaveBeenCalled()
      expect(api.remove).not.toHaveBeenCalled()
      expect(api.cancel).not.toHaveBeenCalled()
    } finally {
      cleanup()
      localStorage.removeItem('open-science-dictation-language')
      window.api = previous
    }
  }
)

it.each(['auto', 'fr', 'es'] as const)(
  'preserves %s when updating or repairing a shared pack',
  async (language) => {
    const previous = window.api
    try {
      for (const operation of ['Update', 'Retry']) {
        rememberDictationLanguage(language)
        const ready: LocalModelSnapshot = {
          availability: 'ready',
          installedRevision: 'v2',
          recommendedRevision: 'v2',
          downloadBytes: 1,
          installedBytes: 1,
          hasFiles: true,
          inUse: false,
          transferredBytes: 1,
          updateAvailable: false
        }
        let state: LocalModelSnapshot =
          operation === 'Update'
            ? { ...ready, installedRevision: 'v1', updateAvailable: true }
            : { ...ready, availability: 'error', installedRevision: undefined, error: 'integrity' }
        const install = vi.fn(async () => (state = ready))
        window.api = {
          ...previous,
          localModels: {
            getSnapshot: async () => state,
            install,
            cancel: vi.fn(),
            remove: vi.fn(),
            setOcrLanguages: vi.fn()
          }
        }
        render(<LocalNarrationControl capability="speech-recognition-whisper" baseReady />)
        fireEvent.click(await screen.findByRole('button', { name: operation }))
        await screen.findByRole('button', { name: 'Uninstall' })
        expect(install).toHaveBeenCalledOnce()
        expect(readDictationLanguage()).toBe(language)
        cleanup()
      }
    } finally {
      cleanup()
      localStorage.removeItem('open-science-dictation-language')
      window.api = previous
    }
  }
)

it('reveals the focused Kokoro card after a layout change and yields to user scrolling', async () => {
  const disconnect = vi.fn()
  const observe = vi.fn()
  let resize!: () => void
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resize = callback
      }
      observe = observe
      disconnect = disconnect
    }
  )
  vi.stubGlobal('api', {
    localModels: {
      getSnapshot: async () => ({
        recommendedRevision: 'v1',
        availability: 'notInstalled',
        downloadBytes: 1024
      })
    }
  })
  try {
    const { container } = render(<LocalNarrationControl focusOnOpen />)
    const card = container.querySelector<HTMLElement>('[data-slot="local-model-card"]')!
    card.scrollIntoView = vi.fn()
    await waitFor(() => expect(document.activeElement).toBe(card))
    expect(observe).toHaveBeenCalledWith(card.parentElement)
    resize()
    expect(card.scrollIntoView).toHaveBeenLastCalledWith({ block: 'nearest' })
    fireEvent.wheel(card)
    expect(disconnect).toHaveBeenCalled()
  } finally {
    cleanup()
    vi.unstubAllGlobals()
  }
})

it('supports explicit downloads, routes cancel to narration and stops polling on unmount', async () => {
  vi.useFakeTimers()
  let snapshot: LocalModelSnapshot = {
    availability: 'notInstalled',
    recommendedRevision: 'ocr-v1',
    downloadBytes: 1024,
    installedBytes: 0,
    hasFiles: false,
    inUse: false,
    transferredBytes: 0,
    updateAvailable: false
  }
  const api = {
    getSnapshot: vi.fn(async () => snapshot),
    install: vi.fn(async () => (snapshot = { ...snapshot, availability: 'installing' })),
    cancel: vi.fn(async () => (snapshot = { ...snapshot, availability: 'notInstalled' })),
    remove: vi.fn(async () => snapshot),
    setOcrLanguages: vi.fn(async () => snapshot)
  }
  const previous = window.api
  window.api = { ...previous, localModels: api }
  const container = document.createElement('div'),
    root = createRoot(container)
  document.body.appendChild(container)
  try {
    await act(async () => root.render(<LocalNarrationControl />))
    expect(api.install).not.toHaveBeenCalled()
    await act(async () => container.querySelector('button')!.click())
    expect(api.install).toHaveBeenCalledExactlyOnceWith('research-narration')
    await act(async () => container.querySelector('button')!.click())
    expect(api.cancel).toHaveBeenCalledExactlyOnceWith('research-narration')
  } finally {
    await act(async () => root.unmount())
    const calls = api.getSnapshot.mock.calls.length
    await vi.advanceTimersByTimeAsync(5000)
    expect(api.getSnapshot).toHaveBeenCalledTimes(calls)
    window.api = previous
    container.remove()
    vi.useRealTimers()
  }
})

it('offers only removal for a known pack without a compatible release', async () => {
  const previous = window.api
  let state: LocalModelSnapshot = {
    availability: 'ready',
    installedRevision: 'old',
    recommendedRevision: '',
    downloadBytes: 0,
    installedBytes: 4,
    hasFiles: true,
    inUse: false,
    transferredBytes: 0,
    updateAvailable: false
  }
  const remove = vi.fn(
    async () =>
      (state = {
        ...state,
        availability: 'notInstalled',
        installedRevision: undefined,
        hasFiles: false
      })
  )
  window.api = {
    ...previous,
    localModels: {
      getSnapshot: async () => state,
      remove,
      install: vi.fn(),
      cancel: vi.fn(),
      setOcrLanguages: vi.fn()
    }
  }
  try {
    render(<LocalNarrationControl capability="speech-recognition-whisper" />)
    const button = await screen.findByRole('button', { name: 'Remove' })
    expect(screen.getAllByRole('button')).toEqual([button])
    fireEvent.click(button)
    await waitFor(() => expect(screen.queryByRole('button')).toBeNull())
    expect(remove).toHaveBeenCalledExactlyOnceWith('speech-recognition-whisper')
  } finally {
    cleanup()
    window.api = previous
  }
})

it.each(['ready', 'cancel', 'error', 'retry', 'reopen and retry'] as const)(
  'only saves the requested language on a successful extension install: %s',
  async (outcome) => {
    const previous = window.api
    let state: LocalModelSnapshot = {
      availability: 'notInstalled',
      recommendedRevision: 'v1',
      downloadBytes: 1,
      installedBytes: 0,
      hasFiles: false,
      inUse: false,
      transferredBytes: 0,
      updateAvailable: false
    }
    const api = {
      getSnapshot: vi.fn(async () => state),
      install: vi.fn(
        async (_capability?: string, installAttemptId?: string) =>
          (state = { ...state, availability: 'installing', installAttemptId })
      ),
      cancel: vi.fn(async () => (state = { ...state, availability: 'notInstalled' })),
      remove: vi.fn(),
      setOcrLanguages: vi.fn()
    }
    window.api = { ...previous, localModels: api }
    try {
      render(<LocalNarrationControl capability="speech-recognition-whisper" baseReady />)
      fireEvent.click(await screen.findByRole('button', { name: 'Install French and Spanish' }))
      const cancel = await screen.findByRole('button', { name: 'Cancel download' })
      expect(readDictationLanguage()).toBe('auto')
      if (outcome === 'cancel') fireEvent.click(cancel)
      else if (outcome === 'retry' || outcome === 'reopen and retry') {
        state = { ...state, availability: 'error', error: 'download' }
        await screen.findByRole('button', { name: 'Retry' }, { timeout: 4000 })
        if (outcome === 'reopen and retry') {
          cleanup()
          render(<LocalNarrationControl capability="speech-recognition-whisper" baseReady />)
          await screen.findByRole('combobox', { name: 'Dictation language' })
        }
        expect(readDictationLanguage()).toBe('auto')
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
        await screen.findByRole('button', { name: 'Cancel download' })
        expect(state.installAttemptId).toBeTruthy()
        expect(state.installAttemptId).not.toBe(api.install.mock.calls[0][1])
        state = { ...state, availability: 'ready', error: undefined }
      } else
        state = {
          ...state,
          availability: outcome,
          error: outcome === 'error' ? 'download' : undefined
        }
      await waitFor(
        () => expect(screen.queryByRole('button', { name: 'Cancel download' })).toBeNull(),
        { timeout: 4000 }
      )
      expect(readDictationLanguage()).toBe(
        outcome === 'ready' || outcome === 'retry' || outcome === 'reopen and retry' ? 'fr' : 'auto'
      )
    } finally {
      cleanup()
      localStorage.removeItem('open-science-dictation-language')
      window.api = previous
    }
  }
)

it.each(['ready', 'cancel', 'error', 'replaced', 'manual'] as const)(
  'reconciles a pending Spanish install after renderer reload: %s',
  async (outcome) => {
    const lib = await import('../lib/dictation-language')
    lib.rememberDictationLanguage('auto')
    const installAttemptId = lib.beginDictationInstall('es')
    const snapshot: LocalModelSnapshot = {
      recommendedRevision: 'v1',
      installAttemptId,
      availability: 'installing',
      inUse: false,
      hasFiles: true,
      downloadBytes: 1,
      installedBytes: 0,
      transferredBytes: 0,
      updateAvailable: false
    }
    lib.observeDictationInstall(snapshot, installAttemptId)
    vi.resetModules()
    const fresh = await import('../lib/dictation-language')
    try {
      expect(fresh.requestedDictationLanguage()).toBe('es')
      expect(fresh.readDictationLanguage()).toBe('auto')
      fresh.observeDictationInstall(
        { ...snapshot, availability: 'notInstalled', installAttemptId: undefined },
        undefined
      )
      expect(fresh.pendingDictationInstallId()).toBe(installAttemptId)
      if (outcome === 'manual') fresh.rememberDictationLanguage('auto')
      fresh.observeDictationInstall(
        {
          ...snapshot,
          availability:
            outcome === 'cancel' ? 'notInstalled' : outcome === 'error' ? 'error' : 'ready',
          error: outcome === 'error' ? 'download' : undefined,
          installAttemptId: outcome === 'replaced' ? crypto.randomUUID() : installAttemptId
        },
        installAttemptId
      )
      expect(fresh.requestedDictationLanguage()).toBe(outcome === 'ready' ? 'es' : 'auto')
      expect(fresh.readDictationLanguage()).toBe(outcome === 'ready' ? 'es' : 'auto')
    } finally {
      fresh.rememberDictationLanguage('auto')
    }
  }
)

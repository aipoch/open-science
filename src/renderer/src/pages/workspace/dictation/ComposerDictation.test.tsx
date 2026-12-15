// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useSettingsStore } from '@/stores/settings-store'
import type { LocalModelSnapshot } from '../../../../../shared/local-models'
import { WEB_EVENT_CONNECTION_STATE_EVENT } from '../../../../../shared/web-event-connection'
import type { MicrophoneAccess } from '../../../../../shared/window-controls'
import {
  beginDictationInstall,
  pendingDictationInstallId,
  rememberDictationLanguage
} from '@/lib/dictation-language'
import {
  applyDocToDom,
  domToDocWithCaret,
  docFromText,
  type ComposerDoc
} from '../composer/composer-doc'
import { ComposerDictation } from './ComposerDictation'
import { captureDictation, MicrophoneDisconnected } from './capture'
import {
  WorkspaceComposerDraftsProvider,
  useWorkspaceComposerDrafts
} from '../workspace-composer-drafts'
import type { DictationTarget } from './draft-delivery'

vi.mock('./capture', () => ({
  captureDictation: vi.fn(),
  MicrophoneDisconnected: class extends Error {}
}))

afterEach(() => {
  cleanup()
  document.documentElement.removeAttribute('data-open-science-web-events')
  localStorage.removeItem('open-science-dictation-language')
  localStorage.removeItem('open-science-dictation-language-pending')
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

const microphoneAccess = vi.fn<(request: boolean) => Promise<MicrophoneAccess>>()
const openMicrophoneSettings = vi.fn(async () => {})
const commit = vi.fn()
const readySnapshot: LocalModelSnapshot = {
  recommendedRevision: 'test',
  availability: 'ready',
  installedRevision: 'test',
  downloadBytes: 1024,
  installedBytes: 1024,
  hasFiles: true,
  inUse: false,
  transferredBytes: 0,
  updateAvailable: false
}
let snapshot: LocalModelSnapshot
const localModels = {
  prepareTranscription: vi.fn(async () => {}),
  cancelTranscription: vi.fn(async () => {}),
  getSnapshot: vi.fn(async () => ({ ...snapshot })),
  install: vi.fn(async () => {}),
  cancel: vi.fn(async () => {})
}
beforeEach(() => {
  snapshot = readySnapshot
  vi.stubGlobal('api', {
    platform: 'darwin',
    window: { microphoneAccess, openMicrophoneSettings },
    localModels
  })
  render(
    <ComposerDictation
      doc={docFromText('draft')}
      editor={{
        current: {
          capture: () => ({
            caret: { nodeIndex: 0, offset: 0 },
            clear: vi.fn(),
            preview: vi.fn(),
            commit
          })
        }
      }}
      onBusyChange={vi.fn()}
    />
  )
})

it.each([
  [{ availability: 'notInstalled', installedRevision: undefined }, 'Enable offline dictation'],
  [{ availability: 'installing' }, 'Downloading…'],
  [{ updateAvailable: true }, 'Update available'],
  [{ availability: 'error', error: 'integrity' }, 'Model verification failed.']
] as const)('guides the browser to existing model settings for %j', async (state, message) => {
  document.documentElement.setAttribute('data-open-science-web-events', '')
  const open = vi
    .spyOn(useSettingsStore.getState(), 'resumeSettingsRoute')
    .mockImplementation(() => {})
  snapshot = { ...readySnapshot, ...state }

  fireEvent.click(await screen.findByRole('button', { name: 'Voice input' }))
  await screen.findByText(message, { exact: false })
  fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }))

  expect(open).toHaveBeenCalledExactlyOnceWith({
    panel: 'model',
    view: { kind: 'local-models' }
  })
  expect(localModels.install).not.toHaveBeenCalled()
  expect(localModels.cancel).not.toHaveBeenCalled()
  expect(localModels.prepareTranscription).not.toHaveBeenCalled()
  expect(captureDictation).not.toHaveBeenCalled()

  snapshot = readySnapshot
  vi.mocked(captureDictation).mockResolvedValue(new Int16Array())
  fireEvent.click(screen.getByRole('button', { name: 'Voice input' }))
  await screen.findByText('No speech detected')
  expect(captureDictation).toHaveBeenCalledOnce()
})

it('reopens browser model setup when preparation discovers the model was removed', async () => {
  document.documentElement.setAttribute('data-open-science-web-events', '')
  localModels.prepareTranscription.mockImplementationOnce(async () => {
    snapshot = { ...readySnapshot, availability: 'notInstalled', installedRevision: undefined }
    throw new Error('Local model is not installed.')
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Voice input' }))
  await screen.findByRole('button', { name: 'Open Settings' })
  expect(captureDictation).not.toHaveBeenCalled()
})

it('keeps browser dictation hidden when no compatible engine is offered', async () => {
  document.documentElement.setAttribute('data-open-science-web-events', '')
  await screen.findByRole('button', { name: 'Voice input' })
  snapshot = { ...readySnapshot, recommendedRevision: '', availability: 'notInstalled' }
  fireEvent(window, new Event('focus'))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Voice input' })).toBeNull())
})

it('uses site permissions, not macOS desktop permissions, when dictating from a browser', async () => {
  document.documentElement.setAttribute('data-open-science-web-events', '')
  vi.mocked(captureDictation).mockRejectedValue(new DOMException('blocked', 'NotAllowedError'))
  fireEvent.click(await screen.findByRole('button', { name: 'Voice input' }))
  await screen.findByText(
    'Allow microphone access in your browser’s site settings, then try again.'
  )
  expect(microphoneAccess).not.toHaveBeenCalled()
  expect(openMicrophoneSettings).not.toHaveBeenCalled()
  expect(localModels.cancelTranscription).toHaveBeenCalledOnce()
})

it('stops browser microphone capture when the local service disconnects', async () => {
  document.documentElement.setAttribute('data-open-science-web-events', '')
  vi.mocked(captureDictation).mockImplementation((signal, callbacks) => {
    callbacks.onReady(vi.fn())
    return new Promise((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    )
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Voice input' }))
  await screen.findByRole('button', { name: 'Stop dictation' })
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent(WEB_EVENT_CONNECTION_STATE_EVENT, { detail: { phase: 'reconnecting' } })
    )
  })
  expect(vi.mocked(captureDictation).mock.calls[0][0].aborted).toBe(true)
  expect(localModels.cancelTranscription).toHaveBeenCalledOnce()
  expect(screen.queryByRole('button', { name: 'Stop dictation' })).toBeNull()
  expect(commit).not.toHaveBeenCalled()
})

it('expires a browser permission wait without committing a late recording', async () => {
  document.documentElement.setAttribute('data-open-science-web-events', '')
  const release = Promise.withResolvers<Int16Array>()
  vi.mocked(captureDictation).mockReturnValue(release.promise)
  const mic = await screen.findByRole('button', { name: 'Voice input' })
  vi.useFakeTimers()
  try {
    await act(async () => {
      fireEvent.click(mic)
    })
    const [signal] = vi.mocked(captureDictation).mock.calls[0]
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(signal.aborted).toBe(true)
    expect(localModels.cancelTranscription).toHaveBeenCalledOnce()
    expect(screen.getByText('Request timed out')).toBeTruthy()
    await act(async () => {
      release.resolve(new Int16Array([1]))
    })
    expect(commit).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Stop dictation' })).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('waits for a fresh start after settings grant and distinguishes a capture failure from OS denial', async () => {
  microphoneAccess.mockResolvedValueOnce('denied').mockResolvedValue('granted')
  vi.mocked(captureDictation).mockRejectedValue(new DOMException('blocked', 'NotAllowedError'))
  fireEvent.click(await screen.findByRole('button', { name: 'Voice input' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Open System Settings' }))
  await waitFor(() => expect(openMicrophoneSettings).toHaveBeenCalledOnce())
  fireEvent(window, new Event('focus'))
  const start = await screen.findByRole('button', { name: 'Start dictation' })
  expect(captureDictation).not.toHaveBeenCalled()
  fireEvent.click(start)
  await screen.findByText('Could not start recording.')
  expect(screen.queryByRole('button', { name: 'Open System Settings' })).toBeNull()
  expect(captureDictation).toHaveBeenCalledOnce()
})

it('ignores a late microphone grant after cancellation', async () => {
  const permission = Promise.withResolvers<MicrophoneAccess>()
  microphoneAccess.mockReturnValue(permission.promise)
  fireEvent.click(await screen.findByRole('button', { name: 'Voice input' }))
  await waitFor(() => expect(microphoneAccess).toHaveBeenCalledWith(true))
  fireEvent.keyDown(window, { key: 'Escape' })
  await act(async () => permission.resolve('granted'))
  expect(captureDictation).not.toHaveBeenCalled()
})

it('keeps the microphone in place and offers cancellation for a slow start', async () => {
  const permission = Promise.withResolvers<MicrophoneAccess>()
  microphoneAccess.mockReturnValue(permission.promise)
  const mic = await screen.findByRole('button', { name: 'Voice input' })
  vi.useFakeTimers()
  try {
    await act(async () => {
      fireEvent.click(mic)
    })
    expect(microphoneAccess).toHaveBeenCalledWith(true)
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
    expect(mic.getAttribute('aria-busy')).toBe('true')

    await act(async () => vi.advanceTimersByTimeAsync(250))
    expect(screen.getByRole('button', { name: 'Cancel' })).toBe(mic)
    fireEvent.click(mic)
    await act(async () => permission.resolve('granted'))
    expect(screen.getByRole('button', { name: 'Voice input' })).toBe(mic)
    expect(localModels.cancelTranscription).toHaveBeenCalledOnce()
    expect(captureDictation).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

it.each(['notInstalled', 'error'] as const)(
  'starts base dictation on the first click after a pending extension install is lost: %s',
  async (availability) => {
    const mic = await screen.findByRole('button', { name: 'Voice input' })
    rememberDictationLanguage('auto')
    const attemptId = beginDictationInstall('es')
    localModels.getSnapshot.mockResolvedValueOnce({
      ...snapshot,
      availability,
      ...(availability === 'error' && { error: 'download', installAttemptId: attemptId })
    })
    microphoneAccess.mockResolvedValue('granted')
    vi.mocked(captureDictation).mockResolvedValue(new Int16Array())

    fireEvent.click(mic)
    await waitFor(() =>
      expect(localModels.prepareTranscription).toHaveBeenCalledExactlyOnceWith(
        expect.any(String),
        'auto'
      )
    )
    await screen.findByText('No speech detected')
    expect(captureDictation).toHaveBeenCalledOnce()
    expect(pendingDictationInstallId()).toBeUndefined()
  }
)

it.each([
  ['fr', 'notInstalled', false],
  ['es', 'installing', false],
  ['fr', 'ready', true],
  ['es', 'error', false]
] as const)(
  'does not capture with a fallback model for %s / %s',
  async (language, availability, updateAvailable) => {
    localStorage.setItem('open-science-dictation-language', language)
    localModels.getSnapshot.mockResolvedValueOnce({
      ...snapshot,
      availability,
      updateAvailable,
      ...(availability === 'error' ? { error: 'integrity' } : {})
    } as typeof snapshot)
    fireEvent.click(await screen.findByRole('button', { name: 'Voice input' }))
    await screen.findByText(
      availability === 'error'
        ? 'Model verification failed. Retry to download a complete copy.'
        : 'Install the dictation language in Settings.'
    )
    expect(localModels.prepareTranscription).not.toHaveBeenCalled()
    expect(microphoneAccess).not.toHaveBeenCalled()
    expect(captureDictation).not.toHaveBeenCalled()
  }
)

it('discards disconnected input and starts a new recording only on explicit retry', async () => {
  microphoneAccess.mockResolvedValue('granted')
  const recording = Promise.withResolvers<Int16Array>()
  const capture = vi.mocked(captureDictation)
  capture
    .mockImplementationOnce((_signal, callbacks) => {
      callbacks.onReady(() => {})
      return recording.promise
    })
    .mockRejectedValueOnce(new DOMException('No input', 'NotFoundError'))
    .mockImplementationOnce((signal, callbacks) => {
      callbacks.onReady(() => {})
      return new Promise((_resolve, reject) =>
        signal.addEventListener(
          'abort',
          () => reject(new DOMException('Cancelled', 'AbortError')),
          {
            once: true
          }
        )
      )
    })
  fireEvent.click(await screen.findByRole('button', { name: 'Voice input' }))
  await screen.findByRole('button', { name: 'Stop dictation' })
  await act(async () => recording.reject(new MicrophoneDisconnected()))
  await screen.findByText('Microphone disconnected.')
  expect(localModels.cancelTranscription).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByText('No microphone found.')
  expect(capture).toHaveBeenCalledTimes(2)
  expect(commit).not.toHaveBeenCalled()

  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByRole('button', { name: 'Stop dictation' })
  expect(capture).toHaveBeenCalledTimes(3)
  fireEvent.keyDown(window, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop dictation' })).toBeNull())
  expect(commit).not.toHaveBeenCalled()
})

it('offers an update without quoting the full pack size before checking reusable weights', async () => {
  localModels.prepareTranscription.mockRejectedValueOnce(new Error('Update required'))
  localModels.getSnapshot.mockImplementation(async () => ({
    ...snapshot,
    hasFiles: true,
    updateAvailable: true,
    installedRevision: 'old'
  }))
  fireEvent.click(await screen.findByRole('button', { name: 'Voice input' }))
  await screen.findByRole('button', { name: 'Update' })
  expect(screen.queryByRole('button', { name: /Download.*MiB/ })).toBeNull()
})

it('downloads before requesting permission and waits for Start dictation', async () => {
  snapshot = {
    ...readySnapshot,
    availability: 'notInstalled',
    installedRevision: undefined,
    hasFiles: false
  }
  localModels.prepareTranscription.mockRejectedValueOnce(new Error('Missing model'))
  localModels.install.mockImplementation(async () => {
    snapshot = readySnapshot
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Voice input' }))
  expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull()
  fireEvent.click(await screen.findByRole('button', { name: /Download.*MiB/ }))
  const start = await screen.findByRole('button', { name: 'Start dictation' }, { timeout: 2500 })
  expect(microphoneAccess).not.toHaveBeenCalled()
  microphoneAccess.mockResolvedValue('granted')
  vi.mocked(captureDictation).mockResolvedValue(new Int16Array())
  fireEvent.click(start)
  await screen.findByText('No speech detected')
  expect(captureDictation).toHaveBeenCalledOnce()
})

it.each([
  'return',
  'slot-return',
  'edit',
  'send',
  'delete',
  'web-switch-while-recording',
  'web-disconnect-after-switch',
  'edit-while-recording',
  'edit-while-finalizing'
] as const)(
  'finishes an in-flight final transcript for its origin after navigation: %s',
  async (scenario) => {
    cleanup()
    const web = scenario.startsWith('web-')
    if (web) document.documentElement.setAttribute('data-open-science-web-events', '')
    // jsdom may not expose the Chromium typed-array Base64 method.
    vi.stubGlobal(
      'Uint8Array',
      class extends Uint8Array {
        toBase64(): string {
          return btoa(String.fromCharCode(...this))
        }
      }
    )
    const result = Promise.withResolvers<string>()
    const transcribe = vi.fn(() => result.promise)
    vi.stubGlobal('api', {
      platform: 'darwin',
      window: { microphoneAccess },
      localModels: { ...localModels, transcribe }
    })
    microphoneAccess.mockResolvedValue('granted')
    const capture = Promise.withResolvers<Int16Array>()
    const finish = vi.fn(() => capture.resolve(new Int16Array([1])))
    vi.mocked(captureDictation).mockImplementation((_signal, cb) => {
      cb.onReady(finish)
      return capture.promise
    })
    let selected = 'A',
      exists = true
    let owner!: ReturnType<typeof useWorkspaceComposerDrafts>
    const slotDraft: ComposerDoc = {
      nodes: [
        { type: 'text', text: 'Topic: ' },
        { type: 'slot', placeholder: 'subject', value: 'AB' }
      ]
    }
    const docs = {
      A: scenario === 'slot-return' ? slotDraft : docFromText('ac'),
      B: docFromText('only B')
    }
    const root = document.createElement('div')
    applyDocToDom(root, docs.A)
    const caret = domToDocWithCaret(
      root,
      scenario === 'slot-return' ? root.lastChild!.firstChild! : root.firstChild!,
      1
    ).caret
    const changeDoc = vi.fn(),
      busy = vi.fn()
    function Harness({ id }: { id: 'A' | 'B' }): React.JSX.Element {
      owner = useWorkspaceComposerDrafts()
      const target: DictationTarget = {
        scope: id,
        projectId: 'p',
        draftKey: id,
        exists: () => exists,
        hasLeft: () => selected !== id,
        matchesParked: () => true,
        changeDoc
      }
      return (
        <ComposerDictation
          key={id}
          target={target}
          doc={docs[id]}
          editor={{
            current: {
              capture: () => ({
                caret,
                preview: vi.fn(),
                clear: vi.fn(),
                commit
              })
            }
          }}
          onBusyChange={busy}
        />
      )
    }
    const tree = (id: 'A' | 'B'): React.JSX.Element => (
      <WorkspaceComposerDraftsProvider>
        <Harness id={id} />
      </WorkspaceComposerDraftsProvider>
    )
    const view = render(tree('A'))
    fireEvent.click(await screen.findByRole('button', { name: 'Voice input' }))
    const editA = (): void => {
      docs.A = docFromText('new draft')
      owner.versionsRef.current.A = 1
      view.rerender(tree('A'))
    }
    if (scenario === 'edit-while-recording') {
      await screen.findByRole('button', { name: 'Stop dictation' })
      editA()
      expect(localModels.cancelTranscription).not.toHaveBeenCalled()
    }
    const stop = await screen.findByRole('button', { name: 'Stop dictation' })
    if (!web) {
      fireEvent.click(stop)
      await waitFor(() => expect(transcribe).toHaveBeenCalledOnce())
    }
    if (scenario === 'edit-while-finalizing') editA()
    if (scenario === 'edit-while-finalizing' || scenario === 'edit-while-recording') {
      await act(async () => result.resolve('b'))
      expect(commit).not.toHaveBeenCalled()
      expect(changeDoc).not.toHaveBeenCalled()
      fireEvent.click(await screen.findByRole('button', { name: 'Insert dictation' }))
      expect(changeDoc).toHaveBeenCalledExactlyOnceWith(docFromText('new draftb'))
      expect(localModels.cancelTranscription).not.toHaveBeenCalled()
      return
    }
    selected = 'B'
    view.rerender(tree('B'))
    expect(finish).toHaveBeenCalledOnce()
    expect(localModels.cancelTranscription).not.toHaveBeenCalled()
    if (web) {
      await waitFor(() => expect(transcribe).toHaveBeenCalledOnce())
      expect(microphoneAccess).not.toHaveBeenCalled()
      if (scenario === 'web-disconnect-after-switch') {
        busy.mockClear()
        await act(async () => {
          window.dispatchEvent(
            new CustomEvent(WEB_EVENT_CONNECTION_STATE_EVENT, { detail: { phase: 'reconnecting' } })
          )
        })
        expect(localModels.cancelTranscription).toHaveBeenCalledOnce()
        expect(busy).not.toHaveBeenCalled()
      }
      await act(async () => result.resolve('b'))
      expect(changeDoc).not.toHaveBeenCalled()
      selected = 'A'
      view.rerender(tree('A'))
      if (scenario === 'web-switch-while-recording') {
        await waitFor(() =>
          expect(changeDoc).toHaveBeenCalledExactlyOnceWith(docFromText('abc'), caret)
        )
      } else {
        await screen.findByRole('button', { name: 'Voice input' })
        expect(changeDoc).not.toHaveBeenCalled()
      }
      return
    }
    if (scenario === 'edit') {
      docs.A = docFromText('new draft')
      owner.versionsRef.current.A = 1
    }
    if (scenario === 'send') owner.dictation.reset('A')
    if (scenario === 'delete') {
      exists = false
      owner.dictation.reset('A', true)
    }
    if (scenario === 'return') {
      selected = 'A'
      view.rerender(tree('A'))
    }
    await act(async () => result.resolve('b'))
    expect(commit).not.toHaveBeenCalled()
    if (scenario === 'slot-return') {
      expect(changeDoc).not.toHaveBeenCalled()
      selected = 'A'
      view.rerender(tree('A'))
      await waitFor(() =>
        expect(changeDoc).toHaveBeenCalledExactlyOnceWith(
          {
            nodes: [
              { type: 'text', text: 'Topic: ' },
              { type: 'slot', placeholder: 'subject', value: 'AbB' }
            ]
          },
          caret
        )
      )
      return
    }
    if (scenario === 'return') {
      expect(changeDoc).toHaveBeenCalledExactlyOnceWith(docFromText('abc'), {
        nodeIndex: 0,
        offset: 1
      })
    } else {
      expect(changeDoc).not.toHaveBeenCalled()
      expect(screen.queryByRole('button', { name: 'Insert dictation' })).toBeNull()
      if (scenario === 'delete') {
        expect(owner.dictation.pending.getState()).toEqual([])
        return
      }
      selected = 'A'
      view.rerender(tree('A'))
      const insert = await screen.findByRole('button', { name: 'Insert dictation' })
      expect(changeDoc).not.toHaveBeenCalled()
      fireEvent.click(insert)
      expect(changeDoc).toHaveBeenCalledOnce()
      expect(owner.dictation.pending.getState()).toEqual([])
    }
  }
)

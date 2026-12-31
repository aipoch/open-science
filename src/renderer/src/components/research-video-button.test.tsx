// @vitest-environment jsdom
import { ResearchVideoProgressLine } from './research-video-progress'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useSettingsStore } from '@/stores/settings-store'
import { i18next } from '@/i18n'
import type { LocalModelSnapshot } from '../../../shared/local-models'
import type {
  ResearchVideoStatusRequest,
  ResearchVideoPresentationStatus
} from '../../../shared/research-video-presentation'
import { ResearchVideoButton } from './research-video-button'
import { RESEARCH_FILM_ENGLISH_NARRATION_REQUIRED } from '@aipoch/research-film/contracts'
import {
  RESEARCH_FILM_BUSY_MESSAGE,
  RESEARCH_FILM_MODEL_TIMEOUT_MESSAGE,
  RESEARCH_FILM_OUTPUT_LIMIT_MESSAGE
} from '../../../shared/research-video-presentation'
const { openPreview, removePreview, openSession } = vi.hoisted(() => ({
  openPreview: vi.fn(),
  removePreview: vi.fn(),
  openSession:
    vi.fn<(projectId: string, id: string, origin: 'user', afterNavigate: () => void) => boolean>()
}))
vi.mock('@/stores/navigation-store', () => ({
  useNavigationStore: { getState: () => ({ openSession }) }
}))
vi.mock('@/stores/preview-workbench-store', async () => {
  const { create } = await import('zustand')
  return {
    usePreviewWorkbenchStore: create(() => ({
      items: [],
      upsertAndActivateItem: openPreview,
      removeItem: removePreview
    }))
  }
})
let root: Root, container: HTMLDivElement
let snapshot: LocalModelSnapshot
let status: ResearchVideoPresentationStatus
const request = { projectId: 'p', sessionId: 'imported', branchId: 'branch' }
const api = {
  notifications: { markRead: vi.fn(async () => {}) },
  previewResources: { release: vi.fn(async () => {}) },
  researchVideo: {
    acquirePreview: vi.fn(async () => ({
      id: 'preview',
      url: '/preview/preview/player.html',
      application: { id: 'a'.repeat(64), path: 'player.html' },
      size: 32
    })),
    status: vi.fn<(scope?: ResearchVideoStatusRequest) => Promise<ResearchVideoPresentationStatus>>(
      async () => status
    ),
    start: vi.fn(
      async (): Promise<ResearchVideoPresentationStatus> =>
        (status = { progress: { phase: 'writing', startedAt: Date.now() } })
    ),
    remove: vi.fn(async () => (status = {})),
    cancel: vi.fn(async () => {
      status = { progress: { phase: 'cancelled', startedAt: Date.now() } }
    })
  },
  localModels: {
    getSnapshot: vi.fn(async () => snapshot),
    install: vi.fn(async () => (snapshot = { ...snapshot, availability: 'installing' })),
    cancel: vi.fn(async () => (snapshot = { ...snapshot, availability: 'notInstalled' }))
  }
}
const click = async (name: string): Promise<void> => {
  const button = Array.from(document.querySelectorAll('button')).find(
    (button) => button.textContent === name || button.getAttribute('aria-label') === name
  )
  expect(button).toBeDefined()
  await act(async () => button!.click())
}
beforeEach(async () => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  api.researchVideo.status.mockImplementation(async () => status)
  await i18next.changeLanguage('en')
  status = {}
  snapshot = {
    availability: 'ready',
    downloadBytes: 128371600,
    installedBytes: 128371600,
    transferredBytes: 0,
    recommendedRevision: 'voice',
    installedRevision: 'voice',
    inUse: false,
    hasFiles: true,
    updateAvailable: false
  }
  vi.stubGlobal('api', api)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root.render(<ResearchVideoButton {...request} />))
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
it('chooses a mode before starting without a chat or fork API, and supports cancellation', async () => {
  expect(api.researchVideo.start).not.toHaveBeenCalled()
  await click('Generate research film')
  await click('Start generation')
  expect(api.researchVideo.start).toHaveBeenCalledExactlyOnceWith(request)
  expect(document.body.textContent).toContain('Writing research film…')
  await click('Run in background')
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(api.researchVideo.cancel).not.toHaveBeenCalled()
  await click('View generation progress')
  expect(document.body.textContent).toContain('Writing research film…')
  expect(api.researchVideo.start).toHaveBeenCalledTimes(1)
  await click('Cancel')
  expect(api.researchVideo.cancel).toHaveBeenCalledExactlyOnceWith(request)
})

it('runs and cancels a Film on the viewed branch from paired Web without local model management', async () => {
  document.documentElement.setAttribute('data-open-science-web-events', 'true')
  document.documentElement.setAttribute('data-open-science-web-caller-location', 'remote')
  try {
    await click('Generate research film')
    await click('Start generation')
    expect(api.researchVideo.start).toHaveBeenCalledExactlyOnceWith(request)
    expect(api.localModels.getSnapshot).not.toHaveBeenCalled()
    await click('Cancel')
    expect(api.researchVideo.cancel).toHaveBeenCalledExactlyOnceWith(request)
  } finally {
    document.documentElement.removeAttribute('data-open-science-web-events')
    document.documentElement.removeAttribute('data-open-science-web-caller-location')
  }
})

it('opens the published Film by scope for paired Web and releases its resource after delivery', async () => {
  document.documentElement.setAttribute('data-open-science-web-events', 'true')
  document.documentElement.setAttribute('data-open-science-web-caller-location', 'remote')
  const bytes = new ArrayBuffer(32)
  const fetchResource = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(bytes))
  try {
    status = {
      result: {
        id: 'film-1',
        title: 'Film',
        duration: 2,
        playerPath: '/local-only',
        sourcePath: '/local-source'
      }
    }
    await click('Generate research film')
    await click('Play research film')
    expect(document.querySelector('[data-browser-surface]')).not.toBeNull()
    expect(document.querySelector('iframe[src="/film-viewer"]')).toBeNull()
    expect(document.querySelector('[data-browser-file-tools]')).toBeNull()
    expect(api.researchVideo.acquirePreview).toHaveBeenCalledExactlyOnceWith({
      ...request,
      mode: 'research-explanation',
      filmId: 'film-1'
    })
    expect(fetchResource).not.toHaveBeenCalled()
    expect(api.previewResources.release).not.toHaveBeenCalled()
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="Close"]')!
        .click()
    })
    expect(api.previewResources.release).toHaveBeenCalledExactlyOnceWith({ resourceId: 'preview' })
    expect(openPreview).not.toHaveBeenCalled()
  } finally {
    fetchResource.mockRestore()
    document.documentElement.removeAttribute('data-open-science-web-events')
    document.documentElement.removeAttribute('data-open-science-web-caller-location')
  }
})

it.each([true, false])(
  'only explains a missing translation on a downgraded film: %s',
  async (fallback) => {
    status = {
      languagePlan: { spoken: 'de', auxiliary: 'zh' },
      result: {
        id: 'film',
        title: 'Water',
        duration: 12,
        playerPath: '/film.html',
        sourcePath: '/film.zip',
        languagePlan: { spoken: 'de' },
        ...(fallback && { subtitleFallback: true as const })
      }
    }
    await click('Generate research film')
    const ready = document.querySelector('[aria-label="Research film ready"]')!
    expect(ready.textContent).toContain('Narration: German')
    expect(ready.textContent?.includes('The translation was incomplete.')).toBe(fallback)
    const footer = document.querySelector('[role="dialog"] footer')!
    expect(footer.textContent).not.toContain('Bilingual subtitles')
    await click('Generate again')
    expect(footer.textContent).toContain('Narration: German')
    expect(footer.textContent).not.toContain('Bilingual subtitles')
  }
)

it('warns about remaining layout issues while keeping the published Film playable', async () => {
  status = {
    result: {
      id: 'layout-film',
      title: 'Dense charts',
      duration: 32,
      playerPath: '/layout.html',
      sourcePath: '/layout.zip',
      visualIssueCount: 3
    }
  }

  await click('Generate research film')

  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
    'Some labels or graphics may overlap or be cut off.'
  )
  await click('Play research film')
  expect(openPreview).toHaveBeenCalledOnce()
})

it('opens the conversation generating the other film from the busy notice', async () => {
  status = {
    preflightError: RESEARCH_FILM_BUSY_MESSAGE,
    blockingSession: { projectId: 'another-project', sessionId: 'running-film' }
  }
  openSession.mockImplementationOnce((_projectId, _id, _origin, afterNavigate) => {
    afterNavigate()
    return true
  })
  await click('Generate research film')
  expect(document.body.textContent).toContain(RESEARCH_FILM_BUSY_MESSAGE)
  await click('Go to conversation')
  expect(openSession).toHaveBeenCalledExactlyOnceWith(
    'another-project',
    'running-film',
    'user',
    expect.any(Function)
  )
  expect(document.querySelector('[role="dialog"]')).toBeNull()
})

it.each(['branch', 'other-branch'])(
  'reopens the running replay from the same conversation on %s',
  async (branchId) => {
    const replay = { ...request, branchId, mode: 'operation-replay' as const }
    api.researchVideo.status.mockImplementation(async (scope) =>
      scope?.mode === replay.mode && scope.branchId === replay.branchId
        ? { progress: { phase: 'writing', startedAt: Date.now() } }
        : { preflightError: RESEARCH_FILM_BUSY_MESSAGE, blockingSession: replay }
    )

    await click('Generate research film')
    expect(document.body.textContent).toContain('Writing research film…')
    expect(document.body.textContent).not.toContain(RESEARCH_FILM_BUSY_MESSAGE)
    expect(document.body.textContent).not.toContain('Go to conversation')
    await click('Cancel')
    expect(api.researchVideo.cancel).toHaveBeenCalledExactlyOnceWith(replay)
  }
)

it('shows the selected voice before generation and skips local installation', async () => {
  status = {
    narration: {
      kind: 'external',
      revision: 'voice-config',
      identity: 'hash',
      label: 'Test provider · voice A'
    }
  }
  snapshot = { ...snapshot, availability: 'notInstalled' }
  await click('Generate research film')
  expect(document.body.textContent).toContain('Test provider · voice A')
  await click('Start generation')
  expect(api.researchVideo.start).toHaveBeenCalledExactlyOnceWith({
    ...request,
    expectedNarrationRevision: 'voice-config'
  })
  expect(api.localModels.getSnapshot).not.toHaveBeenCalled()
})

it.each([
  [{ spoken: 'en' }, 'Narration: English'],
  [{ spoken: 'zh' }, 'Narration: Chinese'],
  [{ spoken: 'es' }, 'Narration: Spanish'],
  [{ spoken: 'de' }, 'Narration: German'],
  [{ spoken: 'ko', auxiliary: 'ru' }, 'Narration: Korean'],
  [{ spoken: 'ru', auxiliary: 'de' }, 'Narration: Russian'],
  [{ spoken: 'en', auxiliary: 'zh' }, 'Narration: English']
] as const)('only previews the voice before authoring (%j)', async (languagePlan, hint) => {
  status = {
    languagePlan,
    narration: {
      kind: 'external',
      revision: 'voice-config',
      identity: 'hash',
      label: 'Speech service A'
    }
  }
  await click('Generate research film')
  const footer = document.querySelector('[role="dialog"] footer')!
  const start = [...footer.querySelectorAll('button')].find(
    (button) => button.textContent === 'Start generation'
  )!
  const description = start.getAttribute('aria-describedby')
  expect(document.getElementById(description!)?.textContent).toBe(hint)
  expect(footer.textContent).not.toContain('Bilingual subtitles')
  expect(document.body.textContent).toContain(
    'Narration will be sent to Speech service A. Charges may apply.'
  )
  expect(document.body.textContent).not.toContain('Install and generate')
  expect(api.localModels.getSnapshot).not.toHaveBeenCalled()
  expect(api.researchVideo.start).not.toHaveBeenCalled()
})

it('uses different language hints for resuming and regenerating without changing the saved film label', async () => {
  status = {
    languagePlan: { spoken: 'zh' },
    resumeLanguagePlan: { spoken: 'zh', auxiliary: 'en' },
    canResume: true,
    result: {
      id: 'saved-film',
      title: 'Saved film',
      duration: 2,
      playerPath: '/saved.html',
      sourcePath: '/saved.zip',
      languagePlan: { spoken: 'fr', auxiliary: 'ja' }
    }
  }
  await click('Generate research film')
  const dialog = document.querySelector('[role="dialog"]')!
  expect(dialog.querySelector('[aria-label="Research film ready"]')?.textContent).toContain(
    'Narration: French · Bilingual subtitles: Japanese / French'
  )
  expect(dialog.querySelector('footer')?.textContent).toContain(
    'Narration: Chinese · Bilingual subtitles: English / Chinese'
  )
  await click('Generate again')
  const confirm = dialog.querySelector('[role="group"][aria-label="Generate again?"]')!
  expect(confirm.textContent).toContain('Narration: Chinese')
  expect(confirm.textContent).not.toContain('Bilingual subtitles')
  expect(api.researchVideo.start).not.toHaveBeenCalled()
})

it('does not describe publishing an existing checkpoint as selecting a new voice', async () => {
  status = {
    canResume: true,
    publishOriginal: true,
    languagePlan: { spoken: 'ja' },
    resumeLanguagePlan: { spoken: 'fr' }
  }
  await click('Generate research film')
  expect(document.querySelector('[role="dialog"] footer')?.textContent).not.toContain('Narration:')
  expect(document.body.textContent).toContain('Resuming publishes the original audio.')
  await click('Generate again')
  expect(document.querySelector('[role="dialog"] footer')?.textContent).toContain(
    'Narration: Japanese'
  )
})

it('shows only the voice in the download notice before authoring', async () => {
  await act(async () => {
    await i18next.changeLanguage('zh-Hans')
  })
  status = { languagePlan: { spoken: 'en', auxiliary: 'zh' } }
  snapshot = { ...snapshot, availability: 'notInstalled' }
  await click('生成研究短片')
  await click('开始生成')
  expect(document.querySelector('[data-alert-level="info"]')?.textContent).toContain('配音：英语')
  expect(document.querySelector('[data-alert-level="info"]')?.textContent).not.toContain('双语字幕')
  expect(api.researchVideo.start).not.toHaveBeenCalled()
})

it('does not send narration to a provider changed after displaying the selection', async () => {
  await click('Generate research film')
  status = {
    narration: { kind: 'external', revision: 'changed', identity: 'hash', label: 'Test provider' }
  }
  await click('Start generation')
  expect(api.researchVideo.start).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain('Narration settings changed')
})

it('continues a checkpoint without waiting for the narration model', async () => {
  status = { canResume: true, preflightError: 'Runtime unavailable' }
  snapshot = { ...snapshot, availability: 'notInstalled' }
  await act(async () => vi.advanceTimersByTimeAsync(30_000))
  await click('Generate research film')
  api.localModels.getSnapshot.mockClear()
  await click('Resume generation')
  expect(api.researchVideo.start).toHaveBeenCalledExactlyOnceWith({ ...request, resume: true })
  expect(api.localModels.getSnapshot).not.toHaveBeenCalled()
})

it.each([
  [RESEARCH_FILM_MODEL_TIMEOUT_MESSAGE, 'Model request timed out. Try again.'],
  [
    'Restricted inference was cancelled.',
    'The model stopped before completing this step. Try again.'
  ],
  [
    'Research film generation stopped before completing (refusal). Try again or select another model.',
    'The model declined to generate this content.'
  ],
  [
    'Research film readiness check timed out. Try again.',
    'Generation preparation timed out. Try again.'
  ],
  ['Research film model setup timed out. Try again.', 'Model setup timed out. Try again.'],
  [
    RESEARCH_FILM_OUTPUT_LIMIT_MESSAGE,
    'The model reached its output limit. Increase the limit or select another model.'
  ],
  [
    'Film is still waiting for the disk. Try again after the disk responds.',
    'Waiting for storage. Try again after it responds.'
  ],
  [
    RESEARCH_FILM_ENGLISH_NARRATION_REQUIRED,
    'Research films require English captions and narration for the audio track. Add an English translation for the Chinese caption and try again.'
  ]
])('explains %s without losing diagnostic details', async (error, summary) => {
  status = { error, progress: { phase: 'failed', startedAt: Date.now() } }
  await click('Generate research film')
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(summary)
  expect(document.querySelector('details pre')?.textContent).toBe(error)
  expect(document.body.textContent?.includes('Open model settings')).toBe(
    error === RESEARCH_FILM_OUTPUT_LIMIT_MESSAGE
  )
})

it('opens model settings from an output limit failure and preserves the copied diagnostic', async () => {
  status = {
    error: RESEARCH_FILM_OUTPUT_LIMIT_MESSAGE,
    progress: { phase: 'failed', startedAt: Date.now() }
  }
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal(
    'navigator',
    Object.create(window.navigator, { clipboard: { value: { writeText } } })
  )
  await click('Generate research film')
  await click('Copy error')
  expect(writeText).toHaveBeenCalledExactlyOnceWith(RESEARCH_FILM_OUTPUT_LIMIT_MESSAGE)
  await click('Open model settings')
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(useSettingsStore.getState().pendingSettingsIntent?.route.panel).toBe('model')
  expect(api.researchVideo.start).not.toHaveBeenCalled()
  useSettingsStore.getState().closeSettings()
})

it.each([
  ['research-explanation', false],
  ['research-explanation', true],
  ['operation-replay', false],
  ['operation-replay', true]
] as const)('retries %s with checkpoint=%s', async (mode, canResume) => {
  status = {
    canResume,
    error: RESEARCH_FILM_MODEL_TIMEOUT_MESSAGE,
    progress: { phase: 'failed', startedAt: Date.now() }
  }
  await act(async () => root.render(<ResearchVideoButton {...request} mode={mode} />))
  await click('Generate research film')
  await click(canResume ? 'Resume generation' : 'Retry')
  expect(api.researchVideo.start).toHaveBeenCalledExactlyOnceWith({
    ...request,
    ...(mode === 'operation-replay' ? { mode } : {}),
    ...(canResume ? { resume: true } : {})
  })
})

it('distinguishes a status read failure while preserving a generation failure', async () => {
  api.researchVideo.status.mockRejectedValue(new Error('Status unavailable'))
  await click('Generate research film')
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    'Could not retrieve generation status.'
  )
  api.researchVideo.status.mockImplementation(async () => status)
  status = {
    error: RESEARCH_FILM_MODEL_TIMEOUT_MESSAGE,
    progress: { phase: 'failed', startedAt: Date.now() }
  }
  await act(async () => vi.advanceTimersByTimeAsync(30_000))
  api.researchVideo.status.mockRejectedValue(new Error('Status unavailable'))
  await act(async () => vi.advanceTimersByTimeAsync(30_000))
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    'Model request timed out. Try again.'
  )
})

it.each([false, true])(
  'handles an admission status read failure (resume=%s) without starting a film',
  async (resume) => {
    if (resume)
      status = {
        canResume: true,
        error: RESEARCH_FILM_MODEL_TIMEOUT_MESSAGE,
        progress: { phase: 'failed', startedAt: Date.now() }
      }
    await click('Generate research film')
    api.researchVideo.status.mockRejectedValueOnce(new Error('Status unavailable'))
    await click(resume ? 'Resume generation' : 'Start generation')
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      resume ? 'Model request timed out. Try again.' : 'Could not retrieve generation status.'
    )
    expect(api.researchVideo.start).not.toHaveBeenCalled()
  }
)

it('keeps raw generation errors in collapsed details and copies the full message', async () => {
  const error = JSON.stringify(
    [{ code: 'invalid_union', message: 'multiple errors'.repeat(300) }],
    null,
    2
  )
  status = {
    canResume: true,
    filmStep: 2,
    progress: { phase: 'failed', startedAt: Date.now() },
    error
  }
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal(
    'navigator',
    Object.create(window.navigator, { clipboard: { value: { writeText } } })
  )
  await click('Generate research film')
  const details = document.querySelector('dialog details, [role="dialog"] details')!
  expect(details.hasAttribute('open')).toBe(false)
  expect(document.querySelector('[role="alert"]')?.textContent).not.toContain(error)
  const copy = Array.from(document.querySelectorAll('button')).find(
    (button) => button.textContent === 'Copy error'
  )!
  expect(copy.closest('details')).toBeNull()
  await click('Copy error')
  expect(writeText).toHaveBeenCalledExactlyOnceWith(error)
  expect(copy.textContent).toBe('Copied')
  expect(details.hasAttribute('open')).toBe(false)
  await act(async () => details.querySelector('summary')!.click())
  expect(details.querySelector('pre')?.textContent).toBe(error)
})

it.each([
  ['initial', 2, 'The model failed while writing the film script.'],
  ['visual-repair', 5, 'The model failed while revising the script after visual review.']
] as const)(
  'shows and copies provider failure context for %s',
  async (purpose, filmStep, title) => {
    const error = 'The provider reported a failed inference.'
    status = {
      canResume: true,
      filmStep,
      progress: { phase: 'failed', startedAt: Date.now() },
      error,
      providerFailure: { phase: 'screenplay', purpose, category: 'auth' }
    }
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal(
      'navigator',
      Object.create(window.navigator, { clipboard: { value: { writeText } } })
    )
    await click('Generate research film')
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(title)
    await click('Copy error')
    expect(writeText).toHaveBeenCalledExactlyOnceWith(
      [title, 'Check the model provider API key or credentials, then retry.', error].join('\n')
    )
  }
)

it('keeps the trigger in a loading state until the initial presentation status is known', async () => {
  let resolveStatus!: (next: ResearchVideoPresentationStatus) => void
  const pendingStatus = new Promise<ResearchVideoPresentationStatus>((resolve) => {
    resolveStatus = resolve
  })
  api.researchVideo.status.mockImplementationOnce(() => pendingStatus)

  await act(async () => root.render(<ResearchVideoButton {...request} sessionId="loading" />))

  const trigger = container.querySelector('button')!
  expect(trigger.textContent).toBe('Loading…')
  expect(trigger.disabled).toBe(true)

  await act(async () =>
    resolveStatus({
      result: {
        id: 'saved',
        title: 'Saved research',
        duration: 10,
        playerPath: '/saved.html',
        sourcePath: '/saved.zip'
      }
    })
  )

  expect(trigger.textContent).toBe('View research film')
  expect(trigger.disabled).toBe(false)
})

it('opens Film after a status RPC never returns without stacking requests', async () => {
  let resolveStatus!: (next: ResearchVideoPresentationStatus) => void
  api.researchVideo.status.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveStatus = resolve
      })
  )
  await act(async () => root.render(<ResearchVideoButton {...request} sessionId="stalled" />))
  const stalledModeCalls = (): number =>
    api.researchVideo.status.mock.calls.filter(([scope]) => scope?.mode === undefined).length
  const calls = stalledModeCalls()
  await act(async () => vi.advanceTimersByTimeAsync(120_000))
  expect(container.querySelector('button')?.disabled).toBe(false)
  await click('Generate research film')
  expect(document.querySelector('[role="alert"]')).not.toBeNull()
  expect(stalledModeCalls()).toBe(calls)
  expect(api.researchVideo.start).not.toHaveBeenCalled()
  await act(async () => resolveStatus({}))
  await click('Start generation')
  expect(api.researchVideo.start).toHaveBeenCalledExactlyOnceWith({
    ...request,
    sessionId: 'stalled'
  })
})

it('allows opening a failed status read and backs off until a retry succeeds', async () => {
  api.researchVideo.status.mockRejectedValueOnce(new Error('temporary status failure'))

  await act(async () => root.render(<ResearchVideoButton {...request} sessionId="retry" />))

  const trigger = container.querySelector('button')!
  expect(trigger.textContent).toBe('Generate research film')
  expect(trigger.disabled).toBe(false)

  status = {
    result: {
      id: 'saved',
      title: 'Saved research',
      duration: 10,
      playerPath: '/saved.html',
      sourcePath: '/saved.zip'
    }
  }
  await act(async () => vi.advanceTimersByTimeAsync(5_000))

  expect(trigger.textContent).toBe('View research film')
  expect(trigger.disabled).toBe(false)
})

it('explains a blocked source and enables generation when a completed reply becomes available', async () => {
  status = { generationBlock: 'awaiting-reply' }
  await act(async () => vi.advanceTimersByTimeAsync(30_000))
  const trigger = container.querySelector('button')!
  expect(trigger.disabled).toBe(false)
  await act(async () => trigger.click())
  expect(document.body.textContent).toContain('Wait for a completed response before generating.')
  expect(
    [...document.querySelectorAll('button')].find((b) => b.textContent === 'Start generation')
  ).toBeUndefined()
  expect(api.researchVideo.start).not.toHaveBeenCalled()
  status = {}
  await act(async () => vi.advanceTimersByTimeAsync(5_000))
  expect(trigger.disabled).toBe(false)
  await click('Start generation')
  expect(api.researchVideo.start).toHaveBeenCalledOnce()
})

it('keeps saved playback available while blocking regeneration during a live response', async () => {
  status = {
    generationBlock: 'busy',
    result: {
      id: 'saved',
      title: 'Saved research',
      duration: 10,
      playerPath: '/saved.html',
      sourcePath: '/saved.zip'
    }
  }
  await act(async () => vi.advanceTimersByTimeAsync(30_000))
  await click('View research film')
  expect(document.body.textContent).toContain(
    'Wait for the current response to finish before generating.'
  )
  const regenerate = [...document.querySelectorAll('button')].find(
    (b) => b.textContent === 'Generate again'
  )!
  expect(regenerate.disabled).toBe(true)
  await click('Play research film')
  expect(openPreview).toHaveBeenCalledWith(expect.objectContaining({ path: '/saved.html' }))
  expect(api.researchVideo.start).not.toHaveBeenCalled()
})
it('hides the previous replay during regeneration and plays the new result on completion', async () => {
  const previous = {
    id: 'previous',
    title: 'Previous operation replay',
    duration: 10,
    playerPath: '/previous.html',
    sourcePath: '/previous.zip'
  }
  status = { result: previous }
  await act(async () => vi.advanceTimersByTimeAsync(30_000))
  expect(api.notifications.markRead).not.toHaveBeenCalled()
  await click('View research film')
  await click('Operation replay')
  expect(api.notifications.markRead).toHaveBeenCalledWith({
    ids: ['research-film:["p","imported","previous"]']
  })
  expect(document.querySelector('[aria-label="Research film ready"]')?.textContent).toContain(
    previous.title
  )
  api.researchVideo.start.mockImplementationOnce(
    async () =>
      (status = {
        result: previous,
        progress: { phase: 'writing', startedAt: Date.now() }
      })
  )
  await click('Generate again')
  await click('Start generation')
  expect(api.researchVideo.start).toHaveBeenCalledExactlyOnceWith({
    ...request,
    mode: 'operation-replay'
  })
  expect(document.body.textContent).toContain('Writing research film…')
  expect(document.querySelector('[aria-label="Research film ready"]')).toBeNull()
  await click('Run in background')
  await click('View generation progress')
  expect(document.querySelector('[aria-label="Research film ready"]')).toBeNull()

  status = {
    result: { ...previous, id: 'new', title: 'New operation replay', playerPath: '/new.html' },
    progress: { phase: 'completed', startedAt: Date.now() }
  }
  await act(async () => vi.advanceTimersByTimeAsync(750))
  expect(document.querySelector('[aria-label="Research film ready"]')?.textContent).toContain(
    'New operation replay'
  )
  expect(api.notifications.markRead).toHaveBeenLastCalledWith({
    ids: ['research-film:["p","imported","new"]']
  })
  await click('Play research film')
  expect(openPreview).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ path: '/new.html' })
  )
})

it('submits the installation and film as one scoped request and restores progress on return', async () => {
  snapshot = { ...snapshot, availability: 'notInstalled', installedRevision: undefined }
  await click('Generate research film')
  await click('Start generation')
  expect(api.researchVideo.start).not.toHaveBeenCalled()
  const download = { narrationDownload: { ...snapshot, availability: 'installing' as const } }
  api.researchVideo.start.mockImplementationOnce(async () => (status = download))
  await click('Install and generate')
  expect(api.researchVideo.start).toHaveBeenCalledExactlyOnceWith({
    ...request,
    installNarration: true
  })
  await act(async () => root.render(null))
  status = {}
  await act(async () => root.render(<ResearchVideoButton {...request} sessionId="other" />))
  expect(container.textContent).toContain('Generate research film')
  status = download
  await act(async () => root.render(<ResearchVideoButton {...request} />))
  await click('View generation progress')
  await click('Cancel')
  expect(api.researchVideo.cancel).toHaveBeenCalledExactlyOnceWith(request)
  expect(api.researchVideo.start).toHaveBeenCalledTimes(1)
})
it('reopens a persisted player and stops polling after leaving the session', async () => {
  status = {
    result: {
      id: 'job',
      title: 'Rainfall',
      duration: 5,
      playerPath: '/data/player.html',
      sourcePath: '/data/sources.zip'
    }
  }
  await act(async () => vi.advanceTimersByTimeAsync(30_000))
  expect(container.querySelectorAll('button')).toHaveLength(1)
  await click('View research film')
  await click('Play research film')
  expect(openPreview).toHaveBeenCalledWith(
    expect.objectContaining({
      path: '/data/player.html',
      name: 'Rainfall.html',
      source: 'local',
      sessionId: 'imported',
      format: 'html'
    })
  )
  await act(async () => root.render(null))
  const count = api.researchVideo.status.mock.calls.length
  await act(async () => vi.advanceTimersByTimeAsync(3000))
  expect(api.researchVideo.status).toHaveBeenCalledTimes(count)
})

it('allows the shared dialog close control to hide progress without cancelling generation', async () => {
  await click('Generate research film')
  await click('Start generation')
  const close = document.querySelector<HTMLButtonElement>(
    '[role="dialog"] button[aria-label="Close"]'
  )
  expect(close).not.toBeNull()
  expect(close?.disabled).toBe(false)
  await act(async () => close!.click())
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(api.researchVideo.cancel).not.toHaveBeenCalled()
  await click('View generation progress')
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  expect(api.researchVideo.start).toHaveBeenCalledTimes(1)
})

it('checks for an existing player before generating, even before the next status poll', async () => {
  status = {
    result: {
      id: 'existing',
      title: 'Existing rainfall explanation',
      duration: 94,
      playerPath: '/data/existing.html',
      sourcePath: '/data/existing.zip'
    }
  }
  snapshot = {
    ...snapshot,
    availability: 'notInstalled',
    hasFiles: false,
    installedRevision: undefined
  }
  await click('Generate research film')
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
    'Existing rainfall explanation'
  )
  expect(api.researchVideo.start).not.toHaveBeenCalled()
  expect(api.localModels.getSnapshot).not.toHaveBeenCalled()
  expect(api.localModels.install).not.toHaveBeenCalled()
  const dialog = document.querySelector('[role="dialog"]')!
  expect(dialog.textContent).toContain('1:34')
  expect(dialog.textContent).toContain('English narration')
  expect(dialog.querySelectorAll('button[data-variant="default"]')).toHaveLength(1)
  expect(dialog.querySelectorAll('button[aria-label="Close"]')).toHaveLength(1)
  expect(document.body.textContent).not.toContain('Open source package')
  await click('Play research film')
  expect(openPreview).toHaveBeenCalledWith(expect.objectContaining({ path: '/data/existing.html' }))
  expect(api.researchVideo.start).not.toHaveBeenCalled()
  await click('View research film')
  await click('Generate again')
  expect(api.localModels.getSnapshot).not.toHaveBeenCalled()
  await click('Start generation')
  expect(api.localModels.getSnapshot).toHaveBeenCalledExactlyOnceWith('research-narration')
  expect(api.researchVideo.start).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain('Install and generate')
  expect(document.body.textContent).toContain('Install the local Kokoro model')
})

it('requires confirmation and permits cancellation before starting a replacement', async () => {
  status = {
    result: {
      id: 'existing',
      title: 'Rainfall',
      duration: 94,
      playerPath: '/data/existing.html',
      sourcePath: '/data/existing.zip'
    }
  }
  await act(async () => vi.advanceTimersByTimeAsync(30_000))
  await click('View research film')
  expect(api.researchVideo.start).not.toHaveBeenCalled()
  await click('Generate again')
  expect(
    document.querySelector('[role="group"][aria-label="Generate again?"]')?.textContent
  ).toContain('several minutes')
  expect(api.researchVideo.start).not.toHaveBeenCalled()
  expect(api.localModels.getSnapshot).not.toHaveBeenCalled()
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
  expect(document.querySelector('[role="alertdialog"]')).toBeNull()
  await click('Cancel')
  expect(document.querySelector('[role="group"][aria-label="Generate again?"]')).toBeNull()
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  expect(api.researchVideo.start).not.toHaveBeenCalled()
  await click('Generate again')
  await click('Start generation')
  expect(document.querySelector('[role="alertdialog"]')).toBeNull()
  expect(api.researchVideo.start).toHaveBeenCalledExactlyOnceWith(request)
})

it('requires installation consent for a transferred narration revision', async () => {
  snapshot = { ...snapshot, installedRevision: 'other-platform', updateAvailable: true }
  await click('Generate research film')
  await click('Start generation')
  expect(api.researchVideo.start).not.toHaveBeenCalled()
  await click('Install and generate')
  expect(api.researchVideo.start).toHaveBeenCalledExactlyOnceWith({
    ...request,
    installNarration: true
  })
})

it('requires inline confirmation to delete a film and closes its preview after deletion', async () => {
  status = {
    result: {
      id: 'saved',
      title: 'Saved',
      duration: 4,
      playerPath: '/film.html',
      sourcePath: '/film.zip'
    }
  }
  await act(async () => vi.advanceTimersByTimeAsync(30_000))
  await click('View research film')
  const openMenu = async (): Promise<void> => {
    const trigger = document.querySelector('[aria-label="More actions"]')!
    await act(async () =>
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    )
    const item = [...document.querySelectorAll('[role="menuitem"]')].find((x) =>
      x.textContent?.includes('Delete research film')
    )!
    expect(item).toBeDefined()
    await act(async () => (item as HTMLElement).click())
  }
  await openMenu()
  expect(api.researchVideo.remove).not.toHaveBeenCalled()
  expect(document.activeElement?.textContent).toBe('Cancel')
  await click('Cancel')
  expect(api.researchVideo.remove).not.toHaveBeenCalled()
  await openMenu()
  await click('Delete research film')
  expect(api.researchVideo.remove).toHaveBeenCalledExactlyOnceWith(request)
  expect(removePreview).toHaveBeenCalledWith('research-video-saved-player')
  expect(document.body.textContent).toContain('Generate research film')
  expect(api.researchVideo.start).not.toHaveBeenCalled()
})

it.each(['failed', 'cancelled'] as const)(
  'freezes elapsed time after %s, including reopening',
  async (phase) => {
    await click('Generate research film')
    await click('Start generation')
    const startedAt = status.progress!.startedAt
    await act(async () => vi.advanceTimersByTimeAsync(3000))
    expect(document.body.textContent).toContain('Elapsed: 3s')
    status = { filmStep: 2, progress: { phase, startedAt, endedAt: startedAt + 3000 } }
    await act(async () => vi.advanceTimersByTimeAsync(5000))
    expect(document.body.textContent).toContain('Elapsed: 3s')
    expect(document.body.textContent).toContain(
      phase === 'failed' ? 'Research video failed' : 'Research video cancelled'
    )
    expect(document.body.textContent).not.toContain('Writing research film…')
    await act(async () => root.render(<ResearchVideoProgressLine progress={status.progress!} />))
    await act(async () => vi.advanceTimersByTimeAsync(5000))
    expect(document.body.textContent).toContain('Elapsed: 3s')
  }
)

it.each([
  [0, '0s'],
  [60, '1m 0s'],
  [394, '6m 34s'],
  [3600, '1h 0m 0s'],
  [3912, '1h 5m 12s']
])('formats %s elapsed seconds', async (seconds, duration) => {
  await act(async () =>
    root.render(
      <ResearchVideoProgressLine
        progress={{
          phase: 'failed',
          startedAt: 1000,
          endedAt: 1000 + seconds * 1000
        }}
      />
    )
  )
  expect(document.body.textContent).toContain(`Elapsed: ${duration}`)
})

it.each([
  [3, 'Repairing film visuals, round 2 of 3…'],
  [undefined, 'Repairing film visuals, round 2…']
] as const)('shows the visual repair round with maximum %s', async (maxRepairRounds, label) => {
  await act(async () =>
    root.render(
      <ResearchVideoProgressLine
        filmStep={5}
        progress={{ phase: 'repairing', startedAt: Date.now(), repairRound: 2, maxRepairRounds }}
      />
    )
  )
  expect(container.querySelector('[role="status"]')?.textContent).toContain(label)
})

it('blocks known failures before narration download and rechecks when the entry is reopened', async () => {
  snapshot = { ...snapshot, availability: 'notInstalled' }
  status = { preflightError: 'Runtime unavailable' }
  await click('Generate research film')
  expect(api.researchVideo.status).toHaveBeenCalledWith({ ...request, checkReadiness: true })
  expect(document.body.textContent).toContain('Runtime unavailable')
  expect(document.querySelector('[data-alert-level="warning"]')).not.toBeNull()
  expect(document.querySelector('[data-alert-level="info"]')).toBeNull()
  expect(document.body.textContent).not.toContain('Install and generate')
  expect(api.localModels.install).not.toHaveBeenCalled()
  expect(api.researchVideo.start).not.toHaveBeenCalled()
  status = {}
  await click('Close')
  await click('Generate research film')
  await click('Start generation')
  expect(document.body.textContent).toContain('Install and generate')
  api.researchVideo.start.mockResolvedValueOnce({ preflightError: 'Model unavailable' })
  await click('Install and generate')
  expect(api.localModels.install).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain('Model unavailable')
})

it('opens model settings from the missing-model warning without starting a film', async () => {
  await act(async () => {
    await i18next.changeLanguage('zh-Hans')
  })
  status = { preflightError: 'Select a model in Settings before generating a research film.' }
  await click('生成研究短片')
  expect(document.querySelector('[data-alert-level="warning"]')?.textContent).toBe(
    '生成研究短片前，请在设置中选择模型。'
  )
  await click('选择模型')
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(useSettingsStore.getState().pendingSettingsIntent?.route.panel).toBe('model')
  expect(api.researchVideo.start).not.toHaveBeenCalled()
  useSettingsStore.getState().closeSettings()
})

it('still plays an existing film when generation preflight is blocked', async () => {
  status = {
    result: {
      id: 'saved',
      title: 'Saved film',
      duration: 5,
      playerPath: '/player.html',
      sourcePath: '/source.zip'
    },
    preflightError: 'Runtime unavailable'
  }
  await click('Generate research film')
  await click('Play research film')
  expect(openPreview).toHaveBeenCalledOnce()
  expect(api.researchVideo.start).not.toHaveBeenCalled()
})

it('allows replay selection when explanation is blocked without starting on selection', async () => {
  status = { generationBlock: 'empty' }
  api.researchVideo.status.mockImplementation(async (scope?: { mode?: string }) =>
    scope?.mode === 'operation-replay' && !status.progress ? {} : status
  )
  await act(async () => vi.advanceTimersByTimeAsync(30_000))
  await click('Generate research film')
  expect(api.researchVideo.start).not.toHaveBeenCalled()
  expect(api.localModels.getSnapshot).not.toHaveBeenCalled()
  expect(document.querySelector('[aria-label="Film mode"]')).not.toBeNull()
  expect(api.researchVideo.status).toHaveBeenCalledWith({ ...request, mode: 'operation-replay' })
  const dialog = document.querySelector('[role="dialog"]')
  expect(dialog).not.toBeNull()
  const readsBeforeSelection = api.researchVideo.status.mock.calls.length
  await click('Operation replay')
  expect(document.querySelector('[role="dialog"]')).toBe(dialog)
  expect(api.researchVideo.status).toHaveBeenCalledTimes(readsBeforeSelection + 1)
  expect(api.researchVideo.status).toHaveBeenLastCalledWith({
    ...request,
    mode: 'operation-replay',
    checkReadiness: true
  })
  expect(api.researchVideo.start).not.toHaveBeenCalled()
  await click('Start generation')
  expect(api.researchVideo.status).toHaveBeenCalledWith({
    ...request,
    mode: 'operation-replay',
    checkReadiness: true
  })
  expect(api.researchVideo.start).toHaveBeenCalledExactlyOnceWith({
    ...request,
    mode: 'operation-replay'
  })
  await click('Cancel')
  expect(api.researchVideo.cancel).toHaveBeenCalledWith({ ...request, mode: 'operation-replay' })
  api.researchVideo.status.mockImplementation(async () => status)
})

it('backs off idle reads and immediately resumes polling for generation', async () => {
  api.researchVideo.status.mockClear()
  await act(async () => vi.advanceTimersByTimeAsync(29_999))
  expect(api.researchVideo.status).not.toHaveBeenCalled()
  await click('Generate research film')
  await click('Start generation')
  api.researchVideo.status.mockClear()
  await act(async () => vi.advanceTimersByTimeAsync(750))
  expect(api.researchVideo.status).toHaveBeenCalled()
})

it('backs off failed status reads, preserves the player, and clears read errors on recovery', async () => {
  status = {
    result: {
      id: 'saved',
      title: 'Saved film',
      duration: 12,
      playerPath: '/saved.html',
      sourcePath: '/sources.zip'
    }
  }
  await act(async () => vi.advanceTimersByTimeAsync(30_000))
  await click('View research film')
  api.researchVideo.status.mockRejectedValue(new Error('Film status connection lost'))
  await act(async () => vi.advanceTimersByTimeAsync(5_000))
  expect(document.body.textContent).toContain('Film status connection lost')
  expect(document.body.textContent).toContain('Saved film')
  api.researchVideo.status.mockClear()
  await act(async () => vi.advanceTimersByTimeAsync(4_999))
  expect(api.researchVideo.status).not.toHaveBeenCalled()
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(api.researchVideo.status).toHaveBeenCalledTimes(3)
  api.researchVideo.status.mockClear()
  await act(async () => vi.advanceTimersByTimeAsync(9_999))
  expect(api.researchVideo.status).not.toHaveBeenCalled()
  api.researchVideo.status.mockImplementation(async () => status)
  await act(async () => vi.advanceTimersByTimeAsync(1))
  expect(document.body.textContent).not.toContain('Film status connection lost')
  expect(document.body.textContent).toContain('Saved film')
})

it('clears a recovered dialog readiness read without clearing a generation failure', async () => {
  api.researchVideo.status.mockImplementation(async (scope) => {
    if (scope?.checkReadiness) throw new Error('Readiness connection lost')
    return status
  })
  await click('Generate research film')
  expect(document.body.textContent).toContain('Readiness connection lost')
  api.researchVideo.status.mockImplementation(async () => status)
  await act(async () => vi.advanceTimersByTimeAsync(5_000))
  expect(document.body.textContent).not.toContain('Readiness connection lost')

  api.researchVideo.start.mockRejectedValueOnce(new Error('Generation request failed'))
  await click('Start generation')
  expect(document.body.textContent).toContain('Generation request failed')
  await act(async () => vi.advanceTimersByTimeAsync(5_000))
  expect(document.body.textContent).toContain('Generation request failed')
})

it('requires consent for the dedicated voice package and pins its identity to generation', async () => {
  const identity = 'kokoro-zh-v11-uint8-r1/zm_009/g2p-2/speed-1'
  status = {
    narration: { kind: 'local', language: 'zh', identity },
    languagePlan: { spoken: 'zh' }
  }
  snapshot = { ...snapshot, availability: 'notInstalled', installedRevision: undefined }
  await click('Generate research film')
  await click('Start generation')
  expect(api.localModels.getSnapshot).toHaveBeenCalledWith('kokoro-zh')
  expect(api.researchVideo.start).not.toHaveBeenCalled()
  await click('Install and generate')
  expect(api.researchVideo.start).toHaveBeenCalledWith({
    ...request,
    installNarration: true,
    expectedLocalVoice: identity
  })
})

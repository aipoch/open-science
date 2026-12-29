// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  NotebookChangedEvent,
  NotebookRunRecord,
  NotebookSessionReference,
  NotebookSessionState
} from '../../../../shared/notebook'
import { WEB_CALLER_LOCATION_ATTRIBUTE } from '../../../../shared/web-caller-location'
import { WEB_EVENT_SURFACE_ATTRIBUTE } from '../../../../shared/web-event-connection'
import { useNotebookRunsById } from './use-notebook-runs-by-id'

const reference: NotebookSessionReference = {
  sessionId: 'session-1',
  projectId: 'project-1',
  workspaceCwd: '/workspace',
  notebookSessionRoot: '/workspace/.notebook',
  dataRoot: '/workspace/data',
  runtimeRoot: '/workspace/runtime',
  runJsonPath: '/workspace/run.json'
}

const makeRun = (runId: string, payload: string): NotebookRunRecord => ({
  runId,
  cellId: `cell-${runId}`,
  source: 'agent',
  kernelKind: 'r',
  script: 'plot(1:3)',
  status: 'completed',
  startedAt: 1,
  text: { stdout: '', stderr: '', traceback: '', plain: [] },
  outputs: [{ type: 'display', data: { 'image/png': payload } }],
  artifacts: [],
  workingFiles: []
})

const makeState = (runs: NotebookRunRecord[]): NotebookSessionState => ({
  id: 'notebook-1',
  sessionId: reference.sessionId,
  cwd: reference.workspaceCwd,
  notebookSessionRoot: reference.notebookSessionRoot,
  dataRoot: reference.dataRoot,
  runtimeRoot: reference.runtimeRoot,
  kernelStatus: 'idle',
  runJsonPath: reference.runJsonPath,
  cells: [],
  runCount: runs.length,
  agentSummaries: [],
  latestRunEnvironments: {},
  runs,
  recentRuns: runs,
  environments: []
})

describe('useNotebookRunsById', () => {
  let changedListener: ((event: NotebookChangedEvent) => void) | undefined
  let stopChanged: ReturnType<typeof vi.fn>

  beforeEach(() => {
    stopChanged = vi.fn()
    changedListener = undefined
    window.api = {
      notebook: {
        state: vi.fn().mockResolvedValue(makeState([makeRun('run-1', 'RklSU1Q=')])),
        onChanged: vi.fn((listener) => {
          changedListener = listener
          return stopChanged
        })
      }
    } as unknown as Window['api']
  })

  it('loads fresh local results even when all tool details are collapsed', async () => {
    window.api = { ...window.api, localFs: {} as Window['api']['localFs'] }
    const { result, unmount } = renderHook(() => useNotebookRunsById(reference, [], false))
    await act(async () => changedListener?.({ ...reference, codeAppendOnly: true }))
    expect(window.api.notebook.state).not.toHaveBeenCalled()
    await act(async () => changedListener?.(reference))
    await waitFor(() => expect(result.current.runsById.has('run-1')).toBe(true))
    unmount()
  })

  it('keeps full run data in local renderer state and refreshes only for the same notebook', async () => {
    const { result, unmount } = renderHook(() => useNotebookRunsById(reference))

    await waitFor(() => expect(result.current.runsById.get('run-1')).toBeDefined())
    expect(window.api.notebook.state).toHaveBeenCalledWith({
      sessionId: 'session-1',
      projectId: 'project-1',
      deferImages: true,
      workspaceCwd: '/workspace'
    })
    expect(result.current.runsById.get('run-1')?.outputs).toEqual([
      { type: 'display', data: { 'image/png': 'RklSU1Q=' } }
    ])

    await act(async () => {
      changedListener?.({ ...reference, sessionId: 'another-session' })
      await Promise.resolve()
    })
    expect(window.api.notebook.state).toHaveBeenCalledTimes(1)

    vi.mocked(window.api.notebook.state).mockResolvedValue(
      makeState([makeRun('run-2', 'U0VDT05E')])
    )
    await act(async () => {
      changedListener?.(reference)
    })
    await waitFor(() => expect(result.current.runsById.get('run-2')).toBeDefined())
    expect(result.current.runsById.has('run-1')).toBe(false)

    unmount()
    expect(stopChanged).toHaveBeenCalledOnce()
  })

  it('coalesces changes while a state request is in flight and then loads the latest state', async () => {
    let resolveInitial: ((state: NotebookSessionState) => void) | undefined
    let resolveChanged: ((state: NotebookSessionState) => void) | undefined
    vi.mocked(window.api.notebook.state)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveInitial = resolve
        })
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveChanged = resolve
        })
      )
    const { result } = renderHook(() => useNotebookRunsById(reference))

    await waitFor(() => expect(window.api.notebook.state).toHaveBeenCalledOnce())
    act(() => changedListener?.(reference))
    expect(window.api.notebook.state).toHaveBeenCalledTimes(1)

    await act(async () => resolveInitial?.(makeState([makeRun('first-run', 'RklSU1Q=')])))
    await waitFor(() => expect(window.api.notebook.state).toHaveBeenCalledTimes(2))

    await act(async () => resolveChanged?.(makeState([makeRun('new-run', 'TkVX')])))
    await waitFor(() => expect(result.current.runsById.has('new-run')).toBe(true))
    expect(result.current.runsById.has('first-run')).toBe(false)
    expect(result.current.runsById.has('new-run')).toBe(true)
  })

  it('hydrates transcript-referenced runs outside the recent state window only once', async () => {
    vi.mocked(window.api.notebook.state)
      .mockResolvedValueOnce(makeState([makeRun('recent-run', 'UkVDRU5U')]))
      .mockResolvedValueOnce(makeState([makeRun('old-run', 'T0xE')]))
      .mockResolvedValueOnce(makeState([makeRun('new-run', 'TkVX')]))

    const { result } = renderHook(() => useNotebookRunsById(reference, ['old-run']))

    await waitFor(() => expect(result.current.runsById.get('old-run')).toBeDefined())
    expect(window.api.notebook.state).toHaveBeenNthCalledWith(2, {
      sessionId: 'session-1',
      projectId: 'project-1',
      deferImages: true,
      workspaceCwd: '/workspace',
      runIds: ['old-run']
    })

    await act(async () => changedListener?.(reference))
    await waitFor(() => expect(result.current.runsById.get('new-run')).toBeDefined())
    expect(window.api.notebook.state).toHaveBeenCalledTimes(3)
    expect(result.current.runsById.get('old-run')).toBeDefined()
  })

  it('retains historical cache and requests only newly expanded run IDs', async () => {
    vi.mocked(window.api.notebook.state)
      .mockResolvedValueOnce(makeState([makeRun('recent-run', 'UkVDRU5U')]))
      .mockResolvedValueOnce(makeState([makeRun('old-run-1', 'T0xEMQ==')]))
      .mockResolvedValueOnce(makeState([makeRun('old-run-2', 'T0xEMg==')]))

    const { result, rerender } = renderHook(
      ({ runIds }) => useNotebookRunsById(reference, runIds),
      { initialProps: { runIds: ['old-run-1'] } }
    )
    await waitFor(() => expect(result.current.runsById.get('old-run-1')).toBeDefined())

    rerender({ runIds: ['old-run-1', 'old-run-2'] })
    await waitFor(() => expect(result.current.runsById.get('old-run-2')).toBeDefined())

    expect(window.api.notebook.state).toHaveBeenCalledTimes(3)
    expect(window.api.notebook.state).toHaveBeenNthCalledWith(3, {
      sessionId: 'session-1',
      projectId: 'project-1',
      deferImages: true,
      workspaceCwd: '/workspace',
      runIds: ['old-run-2']
    })
    expect(result.current.runsById.get('old-run-1')).toBeDefined()
  })

  it('batches targeted hydration requests at the server-enforced limit', async () => {
    const runIds = Array.from(
      { length: 21 },
      (_, index) => `old-run-${String(index).padStart(2, '0')}`
    )
    vi.mocked(window.api.notebook.state).mockImplementation(async (request) =>
      makeState(
        request.runIds?.map((runId) => makeRun(runId, Buffer.from(runId).toString('base64'))) ?? []
      )
    )

    const { result } = renderHook(() => useNotebookRunsById(reference, runIds))
    await waitFor(() => expect(result.current.runsById.get('old-run-20')).toBeDefined())

    expect(window.api.notebook.state).toHaveBeenCalledTimes(3)
    expect(vi.mocked(window.api.notebook.state).mock.calls[1]?.[0].runIds).toHaveLength(20)
    expect(vi.mocked(window.api.notebook.state).mock.calls[2]?.[0].runIds).toEqual(['old-run-20'])
  })
})

it('AUDIT: historical in-flight run refreshes after its completion event', async () => {
  let listener!: (event: NotebookChangedEvent) => void
  let completed = false
  const historical = (): NotebookRunRecord => ({
    ...makeRun('old-running', 'figure'),
    status: completed ? 'completed' : 'running'
  })
  const state = vi.fn(async (request) =>
    makeState(
      request.runIds ? [historical()] : [makeRun(completed ? 'new-recent' : 'recent', 'recent')]
    )
  )
  window.api = {
    notebook: {
      state,
      onChanged: (callback: (event: NotebookChangedEvent) => void) => {
        listener = callback
        return () => undefined
      }
    }
  } as unknown as Window['api']
  const { result, unmount } = renderHook(() => useNotebookRunsById(reference, ['old-running']))
  try {
    await waitFor(() => expect(result.current.runsById.get('old-running')?.status).toBe('running'))
    completed = true
    await act(async () => {
      listener(reference)
    })
    await waitFor(() => expect(result.current.runsById.has('new-recent')).toBe(true))
    await waitFor(() =>
      expect(result.current.runsById.get('old-running')?.status).toBe('completed')
    )
  } finally {
    unmount()
  }
})

it('AUDIT: refreshes a running record evicted from the recent window by the completion event', async () => {
  let listener!: (event: NotebookChangedEvent) => void
  let completed = false
  const initial = { ...makeRun('long-run', ''), status: 'running' as const }
  window.api = {
    notebook: {
      state: vi.fn(async (request) =>
        makeState(
          request.runIds
            ? [completed ? makeRun('long-run', 'final-figure') : initial]
            : completed
              ? [makeRun('recent', '')]
              : [initial]
        )
      ),
      onChanged: (callback: typeof listener) => {
        listener = callback
        return () => undefined
      }
    }
  } as unknown as Window['api']
  const { result, unmount } = renderHook(() => useNotebookRunsById(reference, ['long-run']))
  try {
    await waitFor(() => expect(result.current.runsById.get('long-run')?.status).toBe('running'))
    completed = true
    await act(async () => listener(reference))
    await waitFor(() => expect(result.current.runsById.get('long-run')?.status).toBe('completed'))
    expect(result.current.runsById.get('long-run')?.outputs).toEqual(
      makeRun('long-run', 'final-figure').outputs
    )
  } finally {
    unmount()
  }
})

it('AUDIT: discards an older historical response after a completion notification', async () => {
  let listener!: (event: NotebookChangedEvent) => void
  let resolveOld!: (state: NotebookSessionState) => void
  const old = new Promise<NotebookSessionState>((resolve) => {
    resolveOld = resolve
  })
  let completed = false
  const state = vi.fn(async (request) =>
    request.runIds
      ? completed
        ? makeState([makeRun('long-run', 'final-figure')])
        : old
      : makeState([makeRun(completed ? 'new-recent' : 'recent', '')])
  )
  window.api = {
    notebook: {
      state,
      onChanged: (callback: typeof listener) => {
        listener = callback
        return () => undefined
      }
    }
  } as unknown as Window['api']
  const { result, unmount } = renderHook(() => useNotebookRunsById(reference, ['long-run']))
  try {
    await waitFor(() => expect(state.mock.calls.some(([request]) => request.runIds)).toBe(true))
    completed = true
    await act(async () => listener(reference))
    await waitFor(() => expect(result.current.runsById.get('long-run')?.status).toBe('completed'))
    await act(async () =>
      resolveOld(makeState([{ ...makeRun('long-run', ''), status: 'running' }]))
    )
    expect(result.current.runsById.get('long-run')?.status).toBe('completed')
  } finally {
    unmount()
  }
})

it('tracks isHydratingRequestedRuns until requested historical runs settle or fail', async () => {
  let resolveHistorical!: (state: NotebookSessionState) => void
  const state = vi.fn(async (request: { runIds?: string[] }) =>
    request.runIds
      ? new Promise<NotebookSessionState>((resolve) => {
          resolveHistorical = resolve
        })
      : makeState([])
  )
  window.api = {
    notebook: {
      state,
      onChanged: () => () => undefined
    }
  } as unknown as Window['api']

  const { result, rerender, unmount } = renderHook(
    ({ runIds }: { runIds: string[] }) => useNotebookRunsById(reference, runIds, false),
    { initialProps: { runIds: ['old-run-1', 'missing-run'] } }
  )

  try {
    expect(result.current.isHydratingRequestedRuns).toBe(true)

    await act(async () => {
      resolveHistorical(makeState([makeRun('old-run-1', 'output')]))
    })
    await waitFor(() => expect(result.current.isHydratingRequestedRuns).toBe(false))
    expect(result.current.runsById.has('old-run-1')).toBe(true)
    expect(result.current.retries.has('missing-run')).toBe(true)

    state.mockRejectedValueOnce(new Error('disk error'))
    rerender({ runIds: ['old-run-1', 'failing-run'] })
    await waitFor(() => expect(result.current.retries.has('failing-run')).toBe(true))
    expect(result.current.isHydratingRequestedRuns).toBe(false)
  } finally {
    unmount()
  }
})

it('treats cached queued/running historical runs as hydrating until rehydration settles', async () => {
  let listener!: (event: NotebookChangedEvent) => void
  let resolveRehydration!: (state: NotebookSessionState) => void
  const runningHistorical = { ...makeRun('old-running', ''), status: 'running' as const }
  const queuedHistorical = { ...makeRun('old-queued', ''), status: 'queued' as const }
  let callCount = 0
  const state = vi.fn(async (request: { runIds?: string[] }) => {
    if (!request.runIds) return makeState([])
    callCount += 1
    if (callCount === 1) return makeState([runningHistorical])
    return new Promise<NotebookSessionState>((resolve) => {
      resolveRehydration = resolve
    })
  })
  window.api = {
    notebook: {
      state,
      onChanged: (callback: typeof listener) => {
        listener = callback
        return () => undefined
      }
    }
  } as unknown as Window['api']

  const { result, rerender, unmount } = renderHook(
    ({ runIds }: { runIds: string[] }) => useNotebookRunsById(reference, runIds, true),
    { initialProps: { runIds: ['old-running'] } }
  )

  try {
    await waitFor(() => expect(result.current.runsById.get('old-running')?.status).toBe('running'))
    expect(result.current.isHydratingRequestedRuns).toBe(false)

    // Rehydration is triggered when find requests an already-cached queued run alongside the running one,
    // or on a notebook change event; both cached in-flight runs report hydrating until settled.
    rerender({ runIds: ['old-running', 'old-queued'] })
    expect(result.current.isHydratingRequestedRuns).toBe(true)

    await act(async () => {
      resolveRehydration(
        makeState([
          { ...runningHistorical, status: 'completed' },
          { ...queuedHistorical, status: 'running' }
        ])
      )
    })

    // Even though old-queued settled with status 'running', the hydration attempt itself settled.
    await waitFor(() => expect(result.current.isHydratingRequestedRuns).toBe(false))
    expect(result.current.runsById.get('old-running')?.status).toBe('completed')
    expect(result.current.runsById.get('old-queued')?.status).toBe('running')

    // A subsequent completion notification marks the cached running run as hydrating until resolved.
    await act(async () => listener(reference))
    expect(result.current.isHydratingRequestedRuns).toBe(true)
    await act(async () => {
      resolveRehydration(makeState([makeRun('old-queued', 'done')]))
    })
    await waitFor(() => expect(result.current.isHydratingRequestedRuns).toBe(false))
    expect(result.current.runsById.get('old-queued')?.outputs).toEqual(
      makeRun('old-queued', 'done').outputs
    )
  } finally {
    unmount()
  }
})

it('preserves an in-flight state load when loadRecentRuns becomes false and skips live events on remote web', async () => {
  const resolveState = Promise.withResolvers<NotebookSessionState>()
  const state = vi.fn(() => resolveState.promise)
  const onChanged = vi.fn(() => () => undefined)
  window.api = {
    localFs: {} as Window['api']['localFs'],
    notebook: { state, onChanged }
  } as unknown as Window['api']

  const { result, rerender, unmount } = renderHook(
    ({ loadRecentRuns }: { loadRecentRuns: boolean }) =>
      useNotebookRunsById(reference, [], loadRecentRuns),
    { initialProps: { loadRecentRuns: true } }
  )
  try {
    expect(state).toHaveBeenCalledOnce()
    rerender({ loadRecentRuns: false })
    await act(async () => {
      resolveState.resolve(makeState([makeRun('run-in-flight', 'DATA')]))
      await Promise.resolve()
    })
    await waitFor(() => expect(result.current.runsById.get('run-in-flight')).toBeDefined())
  } finally {
    unmount()
  }

  state.mockClear()
  let remoteListener: ((event: NotebookChangedEvent) => void) | undefined
  window.api = {
    localFs: {} as Window['api']['localFs'],
    notebook: {
      state,
      onChanged: (listener: (event: NotebookChangedEvent) => void) => {
        remoteListener = listener
        return () => undefined
      }
    }
  } as unknown as Window['api']
  document.documentElement.setAttribute(WEB_EVENT_SURFACE_ATTRIBUTE, 'true')
  document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'remote')
  const remoteHook = renderHook(() => useNotebookRunsById(reference, [], false))
  try {
    await act(async () => {
      remoteListener?.(reference)
      await Promise.resolve()
    })
    expect(state).not.toHaveBeenCalled()
  } finally {
    remoteHook.unmount()
    document.documentElement.removeAttribute(WEB_EVENT_SURFACE_ATTRIBUTE)
    document.documentElement.removeAttribute(WEB_CALLER_LOCATION_ATTRIBUTE)
  }
})

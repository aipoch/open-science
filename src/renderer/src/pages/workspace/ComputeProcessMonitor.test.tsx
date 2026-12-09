// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NotebookProcessMonitorSnapshot } from '../../../../shared/notebook-process-monitor'
import type { NotebookProjectResources } from '../../../../shared/notebook-resources'
import type { ComputeResourceTarget } from '@/stores/preview-workbench-contract'
import { ComputeProcessMonitor } from './ComputeProcessMonitor'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const snapshot = (): NotebookProcessMonitorSnapshot => ({
  sampledAt: Date.now(),
  processMetricsAvailable: true,
  host: {
    hostname: 'test-host',
    platform: 'darwin',
    cpuCount: 8,
    cpuPercent: 25,
    memoryTotalBytes: 16 * 1024 ** 3,
    memoryUsedBytes: 8 * 1024 ** 3,
    memoryCommittedBytes: 8 * 1024 ** 3,
    memoryCommitLimitBytes: 16 * 1024 ** 3,
    uptimeSeconds: 100
  },
  instances: ['python', 'repl', 'shell'].map((kind, index) => ({
    id: `instance-${index}`,
    projectId: index === 2 ? 'p2' : 'p1',
    sessionId: 'same-session',
    kind: kind as 'python' | 'repl' | 'shell',
    lane: 'root',
    status: 'idle',
    startedAt: Date.now() - 60_000,
    pid: 100 + index,
    processes: [{ pid: 100 + index, parentPid: 1, command: kind }]
  }))
})

const installerResources = (target: ComputeResourceTarget): NotebookProjectResources => ({
  groups: [
    {
      ...target,
      revision: 'resources',
      resources: [
        {
          id: 'installer',
          group: 'installer',
          phase: 'starting',
          memory: { metric: 'rss', coverage: 'unknown' }
        }
      ]
    }
  ],
  pendingDecisions: [],
  releases: []
})

describe('Compute process monitoring', () => {
  let root: Root
  let container: HTMLDivElement
  const read = vi.fn()
  const terminate = vi.fn()
  const readResources = vi.fn()
  const releaseResources = vi.fn()
  const openSession = vi.fn()
  const onResourceRequestHandled = vi.fn()
  beforeEach(() => {
    vi.useFakeTimers()
    read.mockReset().mockResolvedValue(snapshot())
    terminate.mockReset().mockResolvedValue(undefined)
    readResources.mockReset().mockResolvedValue({ groups: [], pendingDecisions: [], releases: [] })
    releaseResources.mockReset()
    openSession.mockReset()
    onResourceRequestHandled.mockReset()
    Object.assign(window, {
      api: {
        notebook: {
          getProcessMonitor: read,
          terminateMonitoredProcess: terminate,
          getProjectResources: readResources,
          releaseSessionResources: releaseResources
        }
      }
    })
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })
  afterEach(() => {
    act(() => root.unmount())
    document.body.innerHTML = ''
    vi.useRealTimers()
  })
  const mount = async (isActive = true, resourceRequest?: ComputeResourceTarget): Promise<void> => {
    await act(async () =>
      root.render(
        <ComputeProcessMonitor
          isActive={isActive}
          projectId="p1"
          sessionTitles={new Map([['same-session', 'Analysis']])}
          resourceRequest={resourceRequest}
          onResourceRequestHandled={onResourceRequestHandled}
          openSession={openSession}
        />
      )
    )
  }
  const click = async (label: string, scope: ParentNode = container): Promise<void> => {
    const button = [...scope.querySelectorAll('button')].find(
      (item) => item.textContent === label || item.getAttribute('aria-label') === label
    )
    expect(button, label).toBeDefined()
    await act(async () => button!.click())
  }

  const toggleSession = async (index = 0): Promise<void> => {
    const button = container.querySelectorAll<HTMLButtonElement>('button[aria-controls]')[index]
    expect(button).toBeDefined()
    await act(async () => button.click())
  }
  const totals = (): string =>
    container.querySelector('[data-testid="kernel-summary"]')!.textContent!

  it('starts with collapsed sessions and reveals every interpreter across projects on demand', async () => {
    const sample = snapshot()
    sample.instances[0].environment = 'research'
    read.mockResolvedValue(sample)
    await mount()
    expect(container.textContent).toContain('test-host')
    expect(container.textContent).toContain('25.0%')
    expect(totals()).toContain('3 processes')
    expect(
      container.querySelectorAll('details[data-kernel-details], pre, table, svg[role="img"]')
    ).toHaveLength(0)
    await toggleSession()
    const resourceRow = container.querySelector('details[data-kernel-details] summary')!
    expect(resourceRow.textContent).toContain('Python · research')
    expect(resourceRow.textContent).toContain('Idle')
    expect(container.querySelector('[role="img"][aria-label="Python"]')).not.toBeNull()
    expect(container.querySelector('[role="img"][aria-label="JavaScript REPL"]')).not.toBeNull()
    await toggleSession(1)
    expect(container.querySelector('[role="img"][aria-label="Shell"]')).not.toBeNull()
    await click('Current project')
    expect(totals()).toContain('2 processes')
    expect(container.querySelector('[role="img"][aria-label="Shell"]')).toBeNull()
    await click('All projects')
    expect(totals()).toContain('3 processes')
    expect(container.querySelector('[role="img"][aria-label="Shell"]')).not.toBeNull()
  })

  it('shows commit usage and its limit in system details', async () => {
    await mount()
    expect(container.textContent).toContain('Committed / limit')
    expect(container.textContent).toContain('8.0 GB / 16.0 GB')
  })

  it('refreshes project resources manually and clears their errors on successful reads', async () => {
    const failure = 'Could not refresh Notebook resources'
    readResources.mockRejectedValueOnce(new Error('Resources unavailable'))
    await mount()
    expect(container.textContent).toContain(failure)

    await click('Refresh')
    expect(readResources).toHaveBeenLastCalledWith({ projectId: 'p1' })
    expect(container.textContent).not.toContain(failure)

    readResources.mockRejectedValueOnce(new Error('Resources unavailable'))
    await act(async () => vi.advanceTimersByTimeAsync(3000))
    expect(container.textContent).toContain(failure)
    await act(async () => vi.advanceTimersByTimeAsync(3000))
    expect(container.textContent).not.toContain(failure)

    const header = container.querySelector('button[aria-controls]')!.closest('header')!
    await click('Stop all', header)
    const stopError = 'Notebook resources changed. Refresh and review the current resources.'
    expect(container.textContent).toContain(stopError)
    await click('Refresh')
    expect(container.textContent).toContain(stopError)
  })

  it('keeps the Stop all read failure behind localized diagnostics', async () => {
    await mount()
    const rawError = 'Error invoking remote method notebook:project-resources: backend offline'
    readResources.mockRejectedValueOnce(new Error(rawError))
    const header = container.querySelector('button[aria-controls]')!.closest('header')!
    await click('Stop all', header)

    const summary = container.querySelector('[role="alert"]')!
    expect(summary.textContent).toContain('Could not refresh Notebook resources')
    expect(summary.textContent).not.toContain(rawError)
    const details = summary.closest('section')!.querySelector('details')!
    expect(details.querySelector('summary')?.textContent).toContain('Details')
    expect(details.querySelector('pre')?.textContent).toBe(rawError)
    expect(details.open).toBe(false)
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    expect(releaseResources).not.toHaveBeenCalled()
  })

  it('sums current kernel uptimes per session, including idle time, without a duration column', async () => {
    const sample = snapshot()
    sample.instances[0].startedAt = sample.sampledAt - 90_000
    sample.instances[1].startedAt = sample.sampledAt - 120_000
    sample.instances[2].startedAt = sample.sampledAt + 5_000
    read.mockResolvedValue(sample)
    await mount()
    expect(
      [...container.querySelectorAll('[data-session-uptime]')].map((item) => item.textContent)
    ).toEqual(['3m', '0s'])
    expect(
      container.querySelector('[aria-label="Total kernel uptime: 3m"]')?.getAttribute('title')
    ).toContain('including idle time')
    expect(
      container.querySelectorAll('svg[aria-label="CPU usage"], svg[aria-label="Memory usage"]')
    ).toHaveLength(0)
    await toggleSession()
    expect(
      container.querySelectorAll('svg[aria-label="CPU usage"], svg[aria-label="Memory usage"]')
    ).toHaveLength(0)
  })

  it('keeps low CPU visible and scopes totals to the selected project', async () => {
    const sample = snapshot()
    sample.instances.forEach((item, index) => {
      item.cpuCores = index === 0 ? 0.0032 : 0.1
      item.memoryBytes = 10 * 1024 ** 2
    })
    read.mockResolvedValue(sample)
    await mount()
    await toggleSession()
    expect(container.querySelector('[title="0.32% CPU · 100% = 1 core"]')?.textContent).toContain(
      '0.003'
    )
    expect(totals()).toContain('30.0 MB')
    expect(totals()).toContain('0.20 cores')
    await click('Current project')
    expect(totals()).toContain('20.0 MB')
    expect(totals()).toContain('0.10 cores')
  })

  it('keeps a partial tiny CPU total as a valid nonzero lower bound', async () => {
    const sample = snapshot()
    sample.instances[0].cpuCores = 0.0001
    read.mockResolvedValue(sample)
    await mount()
    expect(totals()).toContain('> 0 cores')
    expect(totals()).not.toContain('≥ <')
  })

  it('can return to all projects when the selected project is empty', async () => {
    const sample = snapshot()
    sample.instances = sample.instances.filter((item) => item.projectId !== 'p1')
    read.mockResolvedValue(sample)
    await mount()
    await click('Current project')
    expect(totals()).toContain('0 processes')
    expect(container.querySelector('button[aria-controls]')).toBeNull()
    await click('All projects')
    expect(totals()).toContain('1 process')
    expect(container.querySelector('button[aria-controls]')).not.toBeNull()
  })

  it('reveals the requested project and session even when currently filtered to another project', async () => {
    await mount()
    await click('Current project')
    const request = { projectId: 'p2', sessionId: 'same-session' }
    await mount(true, request)

    expect(totals()).toContain('3 processes')
    const rows = [...container.querySelectorAll<HTMLButtonElement>('button[aria-controls]')]
    expect(rows.map((row) => row.getAttribute('aria-expanded'))).toEqual(['false', 'true'])
    expect(onResourceRequestHandled).toHaveBeenCalledExactlyOnceWith(request)
    expect(openSession).not.toHaveBeenCalled()
    expect(terminate).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    'waits for a fresh sample before falling back when Compute was active: %s',
    async (wasActive) => {
      const sample = snapshot()
      read.mockResolvedValue({ ...sample, instances: [], resourceProjectIds: [] })
      await mount()
      if (!wasActive) await mount(false)

      const next = Promise.withResolvers<NotebookProcessMonitorSnapshot>()
      read.mockReturnValue(next.promise)
      const request = { projectId: 'p2', sessionId: 'same-session' }
      await mount(true, request)
      expect(onResourceRequestHandled).not.toHaveBeenCalled()

      await act(async () => next.resolve({ ...sample, sampledAt: sample.sampledAt + 1 }))
      const rows = [...container.querySelectorAll<HTMLButtonElement>('button[aria-controls]')]
      expect(rows.map((row) => row.getAttribute('aria-expanded'))).toEqual(['false', 'true'])
      expect(onResourceRequestHandled).toHaveBeenCalledExactlyOnceWith(request)
    }
  )

  it.each(['p1', 'p2'])(
    'reveals a resource row in %s even when process monitoring cannot discover it',
    async (projectId) => {
      const empty = { groups: [], pendingDecisions: [], releases: [] }
      read.mockResolvedValue({ ...snapshot(), instances: [], resourceProjectIds: [] })
      await mount()

      const resources = Promise.withResolvers<NotebookProjectResources>()
      read.mockRejectedValue(new Error('Process monitor unavailable'))
      readResources.mockImplementation(({ projectId: id }) =>
        id === projectId ? resources.promise : Promise.resolve(empty)
      )
      const request = { projectId, sessionId: 'same-session' }
      await mount(true, request)
      expect(readResources).toHaveBeenCalledWith({ projectId })
      expect(onResourceRequestHandled).not.toHaveBeenCalled()

      await act(async () => resources.resolve(installerResources(request)))
      expect(onResourceRequestHandled).toHaveBeenCalledExactlyOnceWith(request)
      await mount()
      expect(container.querySelector('button[aria-controls][aria-expanded="true"]')).toBeTruthy()
    }
  )

  it.each(['manual refresh', 'polling'])(
    'retains a failed lookup and reveals the target after retry by %s',
    async (retry) => {
      const empty = { groups: [], pendingDecisions: [], releases: [] }
      read.mockResolvedValue({ ...snapshot(), instances: [], resourceProjectIds: [] })
      const request = { projectId: 'p2', sessionId: 'same-session' }
      let failed = true
      readResources.mockImplementation(async ({ projectId }) => {
        if (projectId !== request.projectId) return empty
        if (failed) throw new Error('Temporary resource lookup failure')
        return installerResources(request)
      })

      await mount(true, request)
      expect(container.textContent).toContain('Could not refresh Notebook resources')
      expect(onResourceRequestHandled).not.toHaveBeenCalled()

      failed = false
      if (retry === 'manual refresh') await click('Refresh')
      else await act(async () => vi.advanceTimersByTimeAsync(3000))

      expect(container.textContent).not.toContain('Could not refresh Notebook resources')
      expect(container.querySelector('button[aria-controls][aria-expanded="true"]')).toBeTruthy()
      expect(onResourceRequestHandled).toHaveBeenCalledExactlyOnceWith(request)
    }
  )

  it('reveals a target confirmed by fresh process metrics while its resource read is pending', async () => {
    const request = { projectId: 'p2', sessionId: 'same-session' }
    const resources = Promise.withResolvers<NotebookProjectResources>()
    readResources.mockImplementation(({ projectId }) =>
      projectId === request.projectId
        ? resources.promise
        : Promise.resolve({ groups: [], pendingDecisions: [], releases: [] })
    )
    await mount(true, request)

    expect(readResources).toHaveBeenCalledWith({ projectId: request.projectId })
    expect(container.querySelector('button[aria-controls][aria-expanded="true"]')).toBeTruthy()
    expect(onResourceRequestHandled).toHaveBeenCalledExactlyOnceWith(request)
    await act(async () => resources.reject(new Error('Temporary resource lookup failure')))
  })

  it('does not infer absence from an empty resource response when process metrics fail', async () => {
    read.mockRejectedValue(new Error('Process monitor unavailable'))
    const request = { projectId: 'p2', sessionId: 'same-session' }
    await mount(true, request)
    expect(onResourceRequestHandled).not.toHaveBeenCalled()

    read.mockResolvedValue(snapshot())
    await click('Refresh')
    expect(container.querySelector('button[aria-controls][aria-expanded="true"]')).toBeTruthy()
    expect(onResourceRequestHandled).toHaveBeenCalledExactlyOnceWith(request)
  })

  it('retries the reveal when its project read is superseded by discovery', async () => {
    const request = { projectId: 'p2', sessionId: 'same-session' }
    const empty = { groups: [], pendingDecisions: [], releases: [] }
    const sample = { ...snapshot(), instances: [] }
    read.mockResolvedValue({ ...sample, resourceProjectIds: [request.projectId] })
    await mount()

    const nextSample = Promise.withResolvers<NotebookProcessMonitorSnapshot>()
    const requestedRead = Promise.withResolvers<NotebookProjectResources>()
    const departureRead = Promise.withResolvers<NotebookProjectResources>()
    let targetReads = 0
    read.mockReturnValue(nextSample.promise)
    readResources.mockImplementation(({ projectId }) => {
      if (projectId !== request.projectId) return Promise.resolve(empty)
      targetReads += 1
      if (targetReads === 1) return requestedRead.promise
      if (targetReads === 2) return departureRead.promise
      return Promise.resolve(installerResources(request))
    })
    await mount(true, request)
    await act(async () =>
      nextSample.resolve({ ...sample, resourceProjectIds: [], sampledAt: sample.sampledAt + 1 })
    )
    expect(targetReads).toBe(2)

    await act(async () => requestedRead.resolve(empty))
    expect(onResourceRequestHandled).not.toHaveBeenCalled()
    await act(async () => departureRead.resolve(installerResources(request)))
    await act(async () => vi.advanceTimersByTimeAsync(3000))
    expect(container.querySelector('button[aria-controls][aria-expanded="true"]')).toBeTruthy()
    expect(onResourceRequestHandled).toHaveBeenCalledExactlyOnceWith(request)
  })

  it('keeps the current project filter when the requested session is visible there', async () => {
    await mount()
    await click('Current project')
    const request = { projectId: 'p1', sessionId: 'same-session' }
    await mount(true, request)

    expect(totals()).toContain('2 processes')
    expect(container.querySelector('button[aria-controls][aria-expanded="true"]')).toBeTruthy()
    expect(onResourceRequestHandled).toHaveBeenCalledExactlyOnceWith(request)
  })

  it.each(['p1', 'no-visible-resources'])(
    'uses the existing all-projects list when the requested session in %s has no resources',
    async (projectId) => {
      await mount()
      await click('Current project')
      const request = { projectId, sessionId: 'missing' }
      await mount(true, request)

      expect(readResources).toHaveBeenCalledWith({ projectId })
      const allProjects = [...container.querySelectorAll('button')].find(
        (button) => button.textContent === 'All projects'
      )
      expect(allProjects?.getAttribute('aria-pressed')).toBe('true')
      expect(totals()).toContain('3 processes')
      expect(container.querySelector('button[aria-controls][aria-expanded="true"]')).toBeNull()
      expect(onResourceRequestHandled).toHaveBeenCalledExactlyOnceWith(request)
    }
  )

  it('preserves expanded sessions through polling and starts new sessions collapsed', async () => {
    const sample = snapshot()
    read.mockResolvedValue(sample)
    await mount()
    await toggleSession()
    read.mockResolvedValue({
      ...sample,
      sampledAt: sample.sampledAt + 3000,
      instances: [
        ...sample.instances,
        { ...sample.instances[0], id: 'new', sessionId: 'new-session' }
      ]
    })
    await act(async () => vi.advanceTimersByTimeAsync(3000))
    expect(container.querySelectorAll('button[aria-controls][aria-expanded="false"]')).toHaveLength(
      2
    )
    const expandedSession = container.querySelector<HTMLButtonElement>(
      'button[aria-controls][aria-expanded="true"]'
    )!
    expect(container.querySelectorAll('details[data-kernel-details]')).toHaveLength(2)
    await act(async () => expandedSession.click())
    expect(
      container.querySelectorAll('details[data-kernel-details], pre, table, svg[role="img"]')
    ).toHaveLength(0)
  })

  it.each([
    [undefined, '—'],
    [0, '0.00'],
    [0.0001, '<0.001'],
    [0.0032, '0.003'],
    [0.15, '0.15']
  ])('renders CPU sample %s as %s cores', async (value, expected) => {
    const sample = snapshot()
    sample.instances = [{ ...sample.instances[0], cpuCores: value }]
    read.mockResolvedValue(sample)
    await mount()
    expect(container.textContent).toContain(`${expected} cores`)
  })

  it('opens an inline form and sends only the exact instance identity for termination', async () => {
    await mount()
    await toggleSession()
    await click('Stop', container.querySelector('[data-kernel-details]')!)
    expect(terminate).not.toHaveBeenCalled()
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    expect(container.querySelector('textarea')).toBe(document.activeElement)
    await click('Cancel', container.querySelector('form')!)
    expect(terminate).not.toHaveBeenCalled()
    await click('Stop', container.querySelector('[data-kernel-details]')!)
    await click('Terminate', container.querySelector('form')!)
    expect(terminate).toHaveBeenCalledExactlyOnceWith({
      id: 'instance-0',
      projectId: 'p1',
      sessionId: 'same-session'
    })
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('combines process rows and other resources and confirms the scoped session release', async () => {
    const group = {
      projectId: 'p1',
      sessionId: 'same-session',
      revision: 'compute-revision',
      resources: [
        { id: 'python', group: 'kernel', kind: 'python', phase: 'idle' },
        { id: 'installer', group: 'installer', environment: 'research', phase: 'starting' },
        { id: 'wait', group: 'operation', phase: 'starting' }
      ].map((resource) => ({ ...resource, memory: { metric: 'rss', coverage: 'unknown' } }))
    }
    readResources.mockResolvedValue({ groups: [group], pendingDecisions: [], releases: [] })
    releaseResources.mockResolvedValue({
      ...group,
      operationId: 'stop-all',
      status: 'released',
      resources: [],
      startedAt: Date.now(),
      continuations: []
    })
    await mount()
    await toggleSession()
    expect(container.querySelector('details[data-kernel-details] summary')?.textContent).toContain(
      'Python'
    )
    const other = [...container.querySelectorAll('summary')].find((row) =>
      row.textContent?.includes('Other resources')
    )!.parentElement!
    expect(other.textContent).toContain('Other resources (1)')
    expect(other.textContent).toContain('Environment installer · research')
    expect(other.textContent).not.toContain('Pending operation')
    const sessionHeader = container.querySelector('button[aria-controls]')!.closest('header')!
    expect(sessionHeader.querySelectorAll('[aria-label="Open session"]')).toHaveLength(1)
    await click('Open session', sessionHeader)
    expect(openSession).toHaveBeenCalledExactlyOnceWith('p1', 'same-session')
    expect(releaseResources).not.toHaveBeenCalled()
    await click('Stop all', sessionHeader)
    expect(releaseResources).not.toHaveBeenCalled()
    const dialog = document.querySelector('[role="alertdialog"]')!
    const textarea = dialog.querySelector('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        textarea,
        'Use smaller batches'
      )
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('Stop', dialog)
    expect(releaseResources).toHaveBeenCalledExactlyOnceWith({
      projectId: 'p1',
      sessionId: 'same-session',
      revision: 'compute-revision',
      stopAll: { comment: 'Use smaller batches' }
    })
    expect(terminate).not.toHaveBeenCalled()
  })

  it('pauses a mounted inactive preview and refreshes when it becomes active', async () => {
    await mount()
    await mount(false)
    await act(async () => vi.advanceTimersByTimeAsync(9000))
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    expect(read).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('test-host')
    await mount(true)
    expect(read).toHaveBeenCalledTimes(2)
    await act(async () => vi.advanceTimersByTimeAsync(3000))
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('does not publish an in-flight sample after its retained preview becomes inactive', async () => {
    await mount()
    const pending = Promise.withResolvers<NotebookProcessMonitorSnapshot>()
    read.mockReturnValueOnce(pending.promise)
    await act(async () => vi.advanceTimersByTimeAsync(3000))
    expect(read).toHaveBeenCalledTimes(2)
    await mount(false)
    const hiddenSample = snapshot()
    hiddenSample.host.hostname = 'hidden-host'
    await act(async () => pending.resolve(hiddenSample))
    expect(container.textContent).toContain('test-host')
    expect(container.textContent).not.toContain('hidden-host')
    await act(async () => vi.advanceTimersByTimeAsync(9000))
    expect(read).toHaveBeenCalledTimes(2)
    await mount(true)
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('pauses polling in hidden tabs and resumes on visibility', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    try {
      await mount()
      hidden.mockReturnValue(true)
      await act(async () => document.dispatchEvent(new Event('visibilitychange')))
      await act(async () => vi.advanceTimersByTimeAsync(9000))
      expect(read).toHaveBeenCalledTimes(1)
      hidden.mockReturnValue(false)
      await act(async () => document.dispatchEvent(new Event('visibilitychange')))
      expect(read).toHaveBeenCalledTimes(2)
    } finally {
      hidden.mockRestore()
    }
  })

  it('requests source only for expanded rows and accepts source from a cached metric sample', async () => {
    const sample = snapshot()
    read.mockImplementation(async ({ sourceIds }: { sourceIds: string[] }) => ({
      ...sample,
      instances: sample.instances.map((item) => ({
        ...item,
        hasLastCell: true,
        ...(sourceIds.includes(item.id)
          ? { lastCell: { code: 'values = [19, 23]', truncated: false } }
          : {})
      }))
    }))
    await mount()
    expect(read).toHaveBeenCalledWith({ sourceIds: [] })
    expect(container.querySelectorAll('pre')).toHaveLength(0)
    await toggleSession()
    const details = container.querySelector<HTMLDetailsElement>('details[data-kernel-details]')!
    await act(async () => {
      details.open = true
      details.dispatchEvent(new Event('toggle'))
    })
    expect(read).toHaveBeenLastCalledWith({ sourceIds: ['instance-0'] })
    expect(container.querySelector('code')?.textContent).toBe('values = [19, 23]')
    await toggleSession()
    expect(
      container.querySelectorAll('details[data-kernel-details], pre, table, svg[role="img"]')
    ).toHaveLength(0)
    await act(async () => vi.advanceTimersByTimeAsync(3000))
    expect(read).toHaveBeenLastCalledWith({ sourceIds: [] })
  })

  it('keeps failed cleanup visible and stops polling when unmounted', async () => {
    terminate.mockRejectedValue(new Error('cleanup unverified'))
    await mount()
    await toggleSession()
    await click('Stop', container.querySelector('[data-kernel-details]')!)
    await click('Terminate', container.querySelector('form')!)
    expect(container.textContent).toContain('Process cleanup could not be confirmed')
    expect(totals()).toContain('3 processes')
    await act(async () => vi.advanceTimersByTimeAsync(3000))
    expect(read).toHaveBeenCalledTimes(3)
    act(() => root.unmount())
    root = { unmount: () => {} } as Root
    await act(async () => vi.advanceTimersByTimeAsync(9000))
    expect(read).toHaveBeenCalledTimes(3)
  })
})

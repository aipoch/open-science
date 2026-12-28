// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

import { createI18nTestStub } from '../../../../../test/i18n-test-stub'
import type { JobSummary } from '../../../../shared/compute'
import { WEB_CALLER_LOCATION_ATTRIBUTE } from '../../../../shared/web-caller-location'
import type { NotebookProjectResources } from '../../../../shared/notebook-resources'
import { useNavigationStore } from '@/stores/navigation-store'
import { useSessionStore, type ChatSession } from '@/stores/session-store'
import { ProjectComputeInbox } from './ProjectComputeInbox'

vi.mock('react-i18next', () => createI18nTestStub())
vi.mock('./ComputeProcessMonitor', () => ({
  ComputeProcessMonitor: ({ isActive }: { isActive?: boolean }) => (
    <div data-testid="process-monitor" data-active={isActive} />
  )
}))
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const session = (id: string, title: string): ChatSession => ({
  id,
  projectId: 'project-1',
  title,
  cwd: '/workspace',
  status: 'idle',
  messages: [],
  createdAt: 1,
  updatedAt: 1
})

const computeJob = (overrides: Partial<JobSummary> = {}): JobSummary => ({
  job_id: 'job-1',
  provider_id: 'ssh:cluster-one',
  display_name: 'Cluster One',
  shape: 'scheduler_cluster',
  session_id: 'session-attention',
  project_id: 'project-1',
  status: 'success',
  intent: 'Fit remote model',
  created_at: Date.now() - 60_000,
  started_at: Date.now() - 50_000,
  finished_at: Date.now() - 10_000,
  exit_code: 0,
  error_code: undefined,
  remote_workdir: '/scratch/job-1',
  stdout_tail: undefined,
  stderr_tail: undefined,
  notified_at: undefined,
  notification_consumed_at: undefined,
  ...overrides
})

const notebookResources = (label = 'research'): NotebookProjectResources => ({
  groups: [
    {
      projectId: 'project-1',
      sessionId: 'session-current',
      revision: 'original',
      resources: [
        {
          id: 'python-original',
          group: 'kernel',
          kind: 'python',
          environment: label,
          phase: 'running',
          memory: { metric: 'rss', coverage: 'unknown', sampledAt: Date.now() }
        }
      ]
    }
  ],
  pendingDecisions: [],
  releases: []
})
const emptyResources = (): NotebookProjectResources => ({
  groups: [],
  pendingDecisions: [],
  releases: []
})

describe('Project Compute inbox', () => {
  let root: Root | undefined

  type Snapshot = NotebookProjectResources | JobSummary[]
  type Listener = (event: { projectId: string; project_id: string }) => void
  const refreshHarness = async (
    source: 'notebook' | 'jobs'
  ): Promise<{
    read: Mock<() => Promise<Snapshot>>
    snapshot: (label: string) => Snapshot
    container: HTMLDivElement
    emit: (projectId?: string, listener?: Listener) => void
    listeners: Listener[]
    unsubscribe: Mock
  }> => {
    vi.useFakeTimers()
    if (source === 'notebook')
      document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'remote')
    const snapshot = (label: string): Snapshot =>
      source === 'jobs' ? [computeJob({ intent: label })] : notebookResources(label)
    const read = vi.fn<() => Promise<Snapshot>>().mockResolvedValue(snapshot('initial result'))
    const listeners: Array<(event: { projectId: string; project_id: string }) => void> = []
    const unsubscribe = vi.fn()
    const subscribe = (listener: Listener): (() => void) => {
      listeners.push(listener)
      return unsubscribe
    }
    Object.assign(window, {
      api: {
        notebook: {
          getProjectActivity: vi.fn().mockResolvedValue({ kernels: [], backgroundRuns: [] }),
          getProjectResources:
            source === 'notebook' ? read : vi.fn().mockResolvedValue(emptyResources()),
          onChanged: source === 'notebook' ? subscribe : () => () => undefined
        },
        compute: {
          jobsList: source === 'jobs' ? read : vi.fn().mockResolvedValue([]),
          onJobUpdated: source === 'jobs' ? subscribe : () => () => undefined
        }
      }
    })
    const container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
    await act(async () => root?.render(<ProjectComputeInbox />))
    const emit = (projectId = 'project-1', listener = listeners.at(-1)!): void =>
      listener({ projectId, project_id: projectId })
    return { read, snapshot, container, emit, listeners, unsubscribe }
  }

  beforeEach(() => {
    useNavigationStore.setState({ view: 'workspace', activeProjectId: 'project-1' })
    useSessionStore.setState({
      sessions: [
        session('session-current', 'Current analysis'),
        session('session-attention', 'Needs review')
      ],
      selectedSessionId: 'session-current'
    })
  })

  afterEach(() => {
    act(() => root?.unmount())
    document.body.innerHTML = ''
    document.documentElement.removeAttribute(WEB_CALLER_LOCATION_ATTRIBUTE)
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  describe.each(['notebook', 'jobs'] as const)('%s event refresh', (source) => {
    it('coalesces in-flight events and publishes the final snapshot without overlapping reads', async () => {
      const h = await refreshHarness(source)
      let resolve!: (value: ReturnType<typeof h.snapshot>) => void
      h.read.mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done
          })
      )
      act(() => {
        for (let i = 0; i < 20; i++) h.emit()
      })
      expect(h.read).toHaveBeenCalledTimes(2)
      h.read.mockResolvedValue(h.snapshot('terminal result'))
      await act(async () => resolve(h.snapshot('stale result')))
      expect(h.read).toHaveBeenCalledTimes(3)
      expect(h.container.textContent).toContain('terminal result')
      expect(h.container.textContent).not.toContain('stale result')
    })

    it('retains successful data and retries failed reads without requiring another event', async () => {
      const h = await refreshHarness(source)
      h.read
        .mockRejectedValueOnce(new Error('temporary transport failure'))
        .mockResolvedValue(h.snapshot('terminal result'))
      await act(async () => h.emit())
      expect(h.container.textContent).toContain('initial result')
      await act(async () => vi.advanceTimersByTimeAsync(1_000))
      expect(h.container.textContent).toContain('terminal result')
      expect(h.read).toHaveBeenCalledTimes(3)
    })

    it('bounds retries and lets a later event restart refresh', async () => {
      const h = await refreshHarness(source)
      h.read.mockRejectedValue(new Error('offline'))
      await act(async () => h.emit())
      await act(async () => vi.advanceTimersByTimeAsync(60_000))
      expect(h.read).toHaveBeenCalledTimes(source === 'notebook' ? 16 : 5)
      h.read.mockResolvedValue(h.snapshot('reconnected result'))
      await act(async () => h.emit())
      expect(h.container.textContent).toContain('reconnected result')
    })

    it('ignores old project responses and callbacks and cancels retries on unmount', async () => {
      const h = await refreshHarness(source)
      let resolve!: (value: ReturnType<typeof h.snapshot>) => void
      h.read.mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done
          })
      )
      act(() => h.emit())
      const oldListener = h.listeners[0]!
      h.read.mockResolvedValue(h.snapshot('new project result'))
      await act(async () => useNavigationStore.setState({ activeProjectId: 'project-2' }))
      expect(h.unsubscribe).toHaveBeenCalledOnce()
      await act(async () => {
        resolve(h.snapshot('old project result'))
        h.emit('project-1', oldListener)
      })
      expect(h.read).toHaveBeenCalledTimes(3)
      expect(h.container.textContent).toContain('new project result')
      expect(h.container.textContent).not.toContain('old project result')
      h.read.mockRejectedValue(new Error('offline'))
      await act(async () => h.emit('project-2'))
      act(() => {
        root?.unmount()
        root = undefined
      })
      await act(async () => vi.advanceTimersByTimeAsync(60_000))
      expect(h.read).toHaveBeenCalledTimes(4)
      expect(h.unsubscribe).toHaveBeenCalledTimes(2)
    })
  })

  it('shows every environment with all managed background Runs in its Session', async () => {
    document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'remote')
    const getProjectActivity = vi.fn().mockResolvedValue({
      kernels: [
        {
          projectId: 'project-1',
          sessionId: 'session-current',
          processKey: 'r:previous',
          kind: 'r',
          environment: 'previous',
          status: 'idle',
          lastActivityAt: Date.now() - 10_000
        },
        {
          projectId: 'project-1',
          sessionId: 'session-current',
          processKey: 'python:research',
          kind: 'python',
          environment: 'research',
          status: 'running',
          lastActivityAt: Date.now() - 1_000
        }
      ],
      backgroundRuns: [
        {
          projectId: 'project-1',
          sessionId: 'session-current',
          runId: 'run-1',
          executionType: 'python',
          processKey: 'python:research',
          title: 'Donor-level QC',
          acceptedAt: Date.now() - 5_000
        },
        {
          projectId: 'project-1',
          sessionId: 'session-current',
          runId: 'run-earlier',
          executionType: 'python',
          processKey: 'python:research',
          title: 'Earlier donor QC',
          acceptedAt: Date.now() - 7_000
        },
        {
          projectId: 'project-1',
          sessionId: 'session-current',
          runId: 'run-previous',
          executionType: 'r',
          processKey: 'r:previous',
          title: 'Previous export',
          acceptedAt: Date.now() - 8_000
        },
        {
          projectId: 'project-1',
          sessionId: 'session-attention',
          runId: 'run-unattached',
          executionType: 'python',
          title: 'Unattached task',
          acceptedAt: Date.now() - 3_000
        }
      ]
    })
    const jobsList = vi.fn().mockResolvedValue([])
    vi.stubGlobal(
      'window',
      Object.assign(window, {
        api: {
          notebook: {
            getProjectActivity,
            getProjectResources: vi.fn().mockResolvedValue({
              ...notebookResources(),
              groups: [
                {
                  ...notebookResources().groups[0],
                  resources: [
                    ...notebookResources().groups[0].resources,
                    {
                      id: 'r-original',
                      group: 'kernel',
                      kind: 'r',
                      environment: 'previous',
                      phase: 'idle',
                      memory: { metric: 'rss', coverage: 'unknown', sampledAt: Date.now() }
                    }
                  ]
                }
              ]
            }),
            onChanged: vi.fn(() => () => undefined)
          },
          compute: { jobsList, onJobUpdated: vi.fn(() => () => undefined) }
        }
      })
    )
    const container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)

    await act(async () => root?.render(<ProjectComputeInbox />))
    await vi.waitFor(() => expect(container.textContent).toContain('Donor-level QC'))

    expect(container.textContent).toContain('Notebook resources')
    expect(container.textContent).toContain('Current analysis')
    expect(container.textContent).toContain('Python · research')
    expect(container.textContent).toContain('Running')
    expect(container.textContent).toContain('Background')
    expect(container.textContent).toContain('R · previous')
    expect(container.textContent).toContain('Earlier donor QC')
    expect(container.textContent).toContain('Previous export')
    expect(container.textContent).not.toContain('Unattached task')
    expect(container.textContent).not.toContain('Background tasks')
    expect(getProjectActivity).toHaveBeenCalledWith({ projectId: 'project-1' })
  })

  it('preserves remote kernel activity without mounting local process controls', async () => {
    document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'remote')
    const getProjectActivity = vi.fn().mockResolvedValue({
      kernels: [
        {
          projectId: 'project-1',
          sessionId: 'session-current',
          processKey: 'python:research',
          kind: 'python',
          environment: 'research',
          status: 'running',
          lastActivityAt: Date.now()
        }
      ],
      backgroundRuns: []
    })
    const jobsList = vi.fn().mockResolvedValue([])
    const openSession = vi.fn()
    useNavigationStore.setState({ openSession })
    vi.stubGlobal(
      'window',
      Object.assign(window, {
        api: {
          sessions: { list: vi.fn().mockResolvedValue({ sessions: [] }) },
          notebook: {
            getProjectActivity,
            getProjectResources: vi.fn().mockResolvedValue(emptyResources()),
            onChanged: vi.fn(() => () => undefined)
          },
          compute: { jobsList, onJobUpdated: vi.fn(() => () => undefined) }
        }
      })
    )
    const container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)

    await act(async () => root?.render(<ProjectComputeInbox />))
    await vi.waitFor(() => expect(container.textContent).toContain('Active kernels'))

    expect(container.querySelector('[data-testid="process-monitor"]')).toBeNull()
    expect(container.textContent).toContain('Current analysis')
    expect(container.textContent).toContain('Python · research')
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Go to Session"]')
    expect(button).toBeTruthy()
    act(() => button?.click())
    expect(openSession).toHaveBeenCalledWith('project-1', 'session-current', 'user')
  })

  it('forwards retained preview activity to the local process monitor', async () => {
    const jobsList = vi.fn().mockResolvedValue([])
    vi.stubGlobal(
      'window',
      Object.assign(window, {
        api: {
          sessions: { list: vi.fn().mockResolvedValue({ sessions: [] }) },
          notebook: {
            getProjectActivity: vi.fn().mockResolvedValue({ kernels: [], backgroundRuns: [] }),
            getProjectResources: vi.fn().mockResolvedValue(emptyResources()),
            onChanged: vi.fn(() => () => undefined)
          },
          compute: { jobsList, onJobUpdated: vi.fn(() => () => undefined) }
        }
      })
    )
    const container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)

    await act(async () => root?.render(<ProjectComputeInbox isActive={false} />))
    expect(
      container.querySelector('[data-testid="process-monitor"]')?.getAttribute('data-active')
    ).toBe('false')
    await act(async () => root?.render(<ProjectComputeInbox isActive />))
    expect(
      container.querySelector('[data-testid="process-monitor"]')?.getAttribute('data-active')
    ).toBe('true')
  })

  it('does not show archived output files in the Compute tab', async () => {
    const h = await refreshHarness('jobs')
    h.read.mockResolvedValueOnce([
      computeJob({
        harvested_at: Date.now(),
        featured_files: ['hpc/job-1/featured/result.csv'],
        hidden_files: ['hpc/job-1/hidden/run.log']
      }),
      computeJob({
        job_id: 'job-2',
        intent: 'Second job',
        harvested_at: Date.now(),
        featured_files: ['hpc/job-2/featured/single.txt']
      })
    ])
    await act(async () => h.emit())

    expect(h.container.textContent).toContain('Fit remote model')
    expect(h.container.textContent).toContain('Second job')
    expect(h.container.textContent).not.toContain('result.csv')
    expect(h.container.textContent).not.toContain('run.log')
    expect(h.container.textContent).not.toContain('single.txt')
    expect(h.container.textContent).not.toContain('Outputs')
  })

  it('distinguishes identically named targets in compact and expanded layouts', async () => {
    const h = await refreshHarness('jobs')
    const jobs = [
      computeJob({
        job_id: 'ray-job',
        provider_id: 'ray:1',
        execution_mode: 'ray_jobs',
        display_name: 'Research',
        harvested_at: Date.now(),
        featured_files: ['hpc/ray-job/featured/report.csv']
      }),
      computeJob({
        job_id: 'modal-job',
        provider_id: 'modal:8d820b1a-ff41-494c-812b-f80ee28eb733',
        display_name: 'Research',
        featured_files: ['hpc/modal-job/featured/unpublished.csv']
      }),
      computeJob({ job_id: 'legacy-job', provider_id: 'ssh:old', display_name: 'Legacy' })
    ]
    h.read.mockResolvedValueOnce(jobs)
    await act(async () => h.emit('project-1'))
    const buttons = [...h.container.querySelectorAll('button')].map((button) =>
      button.textContent?.trim()
    )
    expect(buttons).not.toContain('report.csv')
    expect(buttons).not.toContain('unpublished.csv')
    const labels = ['Ray Jobs · Research', 'Modal Sandboxes · Research', 'Legacy']
    const details = h.container.querySelectorAll('details')
    expect(details).toHaveLength(labels.length)
    labels.forEach((label, index) => {
      expect(details[index].querySelector('summary')?.textContent).toContain(label)
      const wideTarget = [...details[index].nextElementSibling!.querySelectorAll('dt')].find(
        (term) => term.textContent === 'Target'
      )
      expect(wideTarget?.nextElementSibling?.textContent).toBe(label)
    })
  })

  it('opens the sessions for remote Kernels and Compute Jobs', async () => {
    document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'remote')
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(new Date('2026-09-07T08:00:00.000Z'))
    const openSession = vi.fn()
    useNavigationStore.setState({ openSession })
    const getProjectActivity = vi.fn().mockResolvedValue({
      kernels: [
        {
          projectId: 'project-1',
          sessionId: 'session-current',
          processKey: 'python:research',
          kind: 'python',
          environment: 'research',
          status: 'running',
          lastActivityAt: Date.now() - 1_000
        }
      ],
      backgroundRuns: []
    })
    const jobsList = vi.fn().mockResolvedValue([computeJob()])
    vi.stubGlobal(
      'window',
      Object.assign(window, {
        api: {
          notebook: {
            getProjectActivity,
            getProjectResources: vi.fn().mockResolvedValue(notebookResources()),
            onChanged: vi.fn(() => () => undefined)
          },
          compute: { jobsList, onJobUpdated: vi.fn(() => () => undefined) }
        }
      })
    )
    const container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)

    await act(async () => root?.render(<ProjectComputeInbox />))
    await vi.waitFor(() => expect(container.textContent).toContain('Fit remote model'))

    const kernels = within(container).getByRole('region', { name: /^Active kernels/ })
    const jobs = within(container).getByRole('region', { name: 'Compute jobs' })
    const jobDetails = jobs.querySelector('details')!
    expect(jobDetails.open).toBe(false)
    act(() => jobDetails.querySelector('summary')!.click())
    expect(jobDetails.open).toBe(true)
    const kernelButton = within(kernels).getByRole('button', { name: 'Go to Session' })
    const jobButton = within(jobs).getByRole('button', { name: 'Go to Session' })
    for (const button of [kernelButton, jobButton]) {
      expect(button.className).toContain('@3xl/compute:inset-y-0')
      expect(button.className).toContain('@3xl/compute:my-auto')
      expect(button.className).not.toContain('@3xl/compute:-translate-y-1/2')
    }
    act(() => kernelButton.click())
    act(() => jobButton.click())
    expect(openSession).toHaveBeenNthCalledWith(1, 'project-1', 'session-current', 'user')
    expect(openSession).toHaveBeenNthCalledWith(2, 'project-1', 'session-attention', 'user')
    expect(jobsList).toHaveBeenCalledWith({
      projectId: 'project-1',
      since: Date.parse('2026-09-05T08:00:00.000Z')
    })
  })

  it('refreshes once when the earliest completed Compute Job leaves the 48-hour window', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const now = Date.parse('2026-09-07T08:00:00.000Z')
    vi.setSystemTime(now)
    const expiringJob = computeJob({ finished_at: now - 48 * 60 * 60 * 1_000 + 1_000 })
    const jobsList = vi.fn().mockResolvedValueOnce([expiringJob]).mockResolvedValueOnce([])
    vi.stubGlobal(
      'window',
      Object.assign(window, {
        api: {
          notebook: {
            getProjectActivity: vi.fn().mockResolvedValue({ kernels: [], backgroundRuns: [] }),
            getProjectResources: vi.fn().mockResolvedValue(emptyResources()),
            onChanged: vi.fn(() => () => undefined)
          },
          compute: { jobsList, onJobUpdated: vi.fn(() => () => undefined) }
        }
      })
    )
    const container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)

    await act(async () => root?.render(<ProjectComputeInbox />))
    await vi.waitFor(() => expect(container.textContent).toContain('Fit remote model'))

    await act(async () => vi.advanceTimersByTimeAsync(1_001))
    await vi.waitFor(() => expect(jobsList).toHaveBeenCalledTimes(2))
    expect(container.textContent).not.toContain('Fit remote model')
  })

  it.each([
    { execution_mode: 'direct_ssh' as const, expected: 'Unable to confirm cancellation' },
    { execution_mode: undefined, expected: 'Unable to confirm cancellation' },
    { execution_mode: 'slurm' as const, expected: 'Running' }
  ])(
    'keeps an old $execution_mode cancellation failure visible and openable as $expected',
    async ({ execution_mode, expected }) => {
      vi.useFakeTimers()
      const now = Date.parse('2026-09-07T08:00:00.000Z')
      vi.setSystemTime(now)
      const openSession = vi.fn()
      useNavigationStore.setState({ openSession })
      const oldJob = computeJob({
        execution_mode,
        status: 'running',
        created_at: now - 72 * 60 * 60 * 1_000,
        started_at: now - 72 * 60 * 60 * 1_000,
        finished_at: undefined,
        cancellation_status: 'failed',
        cancellation_error: {
          code: 'cancel_confirmation_failed',
          message: 'Remote cancellation could not be confirmed.'
        }
      })
      const jobsList = vi.fn().mockResolvedValue([oldJob])
      let onJobUpdated: ((job: JobSummary) => void) | undefined
      Object.assign(window, {
        api: {
          notebook: {
            getProjectActivity: vi.fn().mockResolvedValue({ kernels: [], backgroundRuns: [] }),
            getProjectResources: vi.fn().mockResolvedValue(emptyResources()),
            onChanged: vi.fn(() => () => undefined)
          },
          compute: {
            jobsList,
            onJobUpdated: (listener: typeof onJobUpdated) => {
              onJobUpdated = listener
              return () => undefined
            }
          }
        }
      })
      const container = document.createElement('div')
      document.body.append(container)
      root = createRoot(container)

      await act(async () => root?.render(<ProjectComputeInbox />))

      // Mobile and desktop both report the unresolved cancellation, without expiring it
      // as a completed job or removing the route to its Session and Retry action.
      expect(container.querySelector('summary')?.textContent).toContain(expected)
      expect(container.querySelector('dl.hidden')?.textContent).toContain(expected)
      const goToSession = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Go to Session"]'
      )!
      expect(goToSession.disabled).toBe(false)
      act(() => goToSession.click())
      expect(openSession).toHaveBeenCalledWith('project-1', 'session-attention', 'user')
      await act(async () => vi.advanceTimersByTimeAsync(48 * 60 * 60 * 1_000))
      expect(jobsList).toHaveBeenCalledOnce()
      expect(container.textContent).toContain('Fit remote model')

      const retryingJob: JobSummary = {
        ...oldJob,
        cancellation_status: 'cancelling',
        cancellation_error: undefined
      }
      jobsList.mockResolvedValue([retryingJob])
      await act(async () => onJobUpdated?.(retryingJob))
      expect(container.querySelector('summary')?.textContent).toContain('Cancelling')
      expect(container.textContent).not.toContain('Unable to confirm cancellation')
    }
  )

  it('refreshes Kernel and Compute Job queries only from their matching Project events', async () => {
    document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'remote')
    const calls: string[] = []
    let notebookChanged: ((event: { projectId: string }) => void) | undefined
    let jobUpdated: ((job: { project_id?: string }) => void) | undefined
    const getProjectActivity = vi.fn(async () => {
      calls.push('notebook-query')
      return { kernels: [], backgroundRuns: [] }
    })
    const jobsList = vi.fn(async () => {
      calls.push('jobs-query')
      return []
    })
    const onNotebookChanged = vi.fn((listener: typeof notebookChanged) => {
      calls.push('notebook-subscribe')
      notebookChanged = listener
      return () => undefined
    })
    const onJobUpdated = vi.fn((listener: typeof jobUpdated) => {
      calls.push('jobs-subscribe')
      jobUpdated = listener
      return () => undefined
    })
    vi.stubGlobal(
      'window',
      Object.assign(window, {
        api: {
          notebook: {
            getProjectActivity,
            getProjectResources: vi.fn().mockResolvedValue(emptyResources()),
            onChanged: onNotebookChanged
          },
          compute: { jobsList, onJobUpdated }
        }
      })
    )
    const container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)

    await act(async () => root?.render(<ProjectComputeInbox />))
    await vi.waitFor(() => expect(jobsList).toHaveBeenCalledOnce())

    expect(calls.indexOf('notebook-subscribe')).toBeLessThan(calls.indexOf('notebook-query'))
    expect(calls.indexOf('jobs-subscribe')).toBeLessThan(calls.indexOf('jobs-query'))
    act(() => notebookChanged?.({ projectId: 'project-2' }))
    act(() => jobUpdated?.({ project_id: 'project-2' }))
    expect(getProjectActivity).toHaveBeenCalledOnce()
    expect(jobsList).toHaveBeenCalledOnce()

    act(() => notebookChanged?.({ projectId: 'project-1' }))
    await vi.waitFor(() => expect(getProjectActivity).toHaveBeenCalledTimes(2))
    expect(jobsList).toHaveBeenCalledOnce()

    act(() => jobUpdated?.({ project_id: 'project-1' }))
    await vi.waitFor(() => expect(jobsList).toHaveBeenCalledTimes(2))
    expect(getProjectActivity).toHaveBeenCalledTimes(2)
  })
})

// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type {
  NotebookMemoryRejectedEvent,
  NotebookMemoryPolicyChangedEvent
} from '../../../../shared/notebook-memory'
import { useNotebookMemoryNoticeStore } from '@/stores/notebook-memory-notice-store'
import type { ComputeResourceTarget } from '@/stores/preview-workbench-contract'
import { WEB_CALLER_LOCATION_ATTRIBUTE } from '../../../../shared/web-caller-location'
import { BottomNoticeStack } from '@/components/ActionToast'
import {
  HomeComputeBridge,
  NotebookMemoryNoticeBridge,
  NotebookMemoryPressureNotice
} from './NotebookMemoryNoticeBridge'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let container: HTMLDivElement
let changed: (event: NotebookMemoryPolicyChangedEvent) => void
let rejected: (event: NotebookMemoryRejectedEvent) => void
const execute = vi.fn()
const unsubscribeMemoryPolicy = vi.fn()

beforeEach(() => {
  execute.mockReset()
  unsubscribeMemoryPolicy.mockReset()
  useNotebookMemoryNoticeStore.setState({
    rejection: undefined,
    latestCheck: undefined,
    terminal: undefined,
    dismissedRefusalIds: [],
    dismissedPressureScopes: [],
    pressure: undefined
  })
  window.api = {
    notebook: {
      onMemoryRejected: vi.fn((listener) => {
        rejected = listener
        return vi.fn()
      }),
      onMemoryPolicyChanged: vi.fn((listener) => {
        changed = listener
        return unsubscribeMemoryPolicy
      }),
      execute
    }
  } as never
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.restoreAllMocks()
})

it('shows a live Agent refusal without a Notebook pane and ends it on Escape', async () => {
  const continueExecution = vi.fn()
  await act(async () => {
    root.render(<NotebookMemoryNoticeBridge projectId="project" onContinue={continueExecution} />)
  })
  await act(async () => {
    rejected({
      projectId: 'project',
      sessionId: 'session',
      source: 'agent',
      refusalId: 'refusal',
      memory: {
        status: 'pressured',
        reason: 'windows-physical-low',
        source: 'windows-performance-info',
        executionScope: 'windows:host',
        checkedAt: 1
      }
    })
  })

  expect(screen.getByRole('dialog', { name: 'System memory is under pressure' })).toBeTruthy()
  expect(screen.getByText(/send a new message/i)).toBeTruthy()
  expect(continueExecution).not.toHaveBeenCalled()
  expect(execute).not.toHaveBeenCalled()

  await act(async () => fireEvent.keyDown(document.body, { key: 'Escape' }))

  expect(screen.queryByRole('dialog')).toBeNull()
  expect(continueExecution).not.toHaveBeenCalled()
  expect(execute).not.toHaveBeenCalled()
})

it('leaves the normal composer as the Agent recovery entry', async () => {
  const openReproduction = vi.fn()
  await act(async () =>
    root.render(<NotebookMemoryNoticeBridge projectId="project" onContinue={openReproduction} />)
  )
  await act(async () =>
    rejected({
      projectId: 'project',
      sessionId: 'session',
      source: 'agent',
      refusalId: 'refusal',
      memory: {
        status: 'unavailable',
        reason: 'low',
        source: 'linux-procfs',
        executionScope: 'linux:host',
        checkedAt: 1
      }
    })
  )
  expect(screen.queryByRole('button', { name: 'Check and continue' })).toBeNull()
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' })))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(openReproduction).not.toHaveBeenCalled()
  expect(execute).not.toHaveBeenCalled()
})

it('keeps resource management available for a reproduction refusal in another project', async () => {
  const openChecks = vi.fn()
  await act(async () =>
    root.render(
      <NotebookMemoryNoticeBridge
        projectId="current-project"
        onManage={vi.fn()}
        onContinue={openChecks}
      />
    )
  )
  await act(async () =>
    rejected({
      projectId: 'affected-project',
      sessionId: 'session',
      source: 'reproduction',
      memory: {
        status: 'pressured',
        reason: 'linux-memory-low',
        source: 'linux-proc',
        executionScope: 'linux:host',
        checkedAt: 1
      }
    })
  )
  expect(screen.getByRole('button', { name: 'Open reproducibility checks' })).toHaveProperty(
    'disabled',
    true
  )
  expect(screen.getByRole('button', { name: 'Manage Notebook resources' })).toHaveProperty(
    'disabled',
    false
  )
  expect(openChecks).not.toHaveBeenCalled()
})

it('updates recovery without running and opens resources for the rejected session on Manage', async () => {
  const continueExecution = vi.fn()
  const openResources = vi.fn((_target: ComputeResourceTarget | undefined, onOpened: () => void) =>
    onOpened()
  )
  await act(async () =>
    root.render(
      <>
        <NotebookMemoryNoticeBridge
          projectId="another-project"
          onManage={openResources}
          onContinue={continueExecution}
        />
        <NotebookMemoryPressureNotice />
      </>
    )
  )
  await act(async () =>
    rejected({
      projectId: 'project',
      sessionId: 'session',
      source: 'agent',
      refusalId: 'r',
      memory: {
        status: 'pressured',
        reason: 'linux-cgroup-high',
        source: 'linux-proc-cgroup-v2',
        executionScope: 'linux:cgroup-v2:/tenant/child',
        limitingCgroupPath: '/tenant',
        cgroupConstraints: [{ path: '/tenant', currentBytes: 1024 ** 3, highBytes: 1024 ** 3 }],
        checkedAt: 1
      }
    })
  )
  await act(async () =>
    changed({
      hasLiveResources: true,
      memory: {
        status: 'healthy',
        reason: 'healthy',
        source: 'linux-proc-cgroup-v2',
        executionScope: 'linux:cgroup-v2:/tenant/child',
        cgroupConstraints: [
          { path: '/tenant/child', currentBytes: 42, highBytes: 100 },
          { path: '/tenant', currentBytes: 512 * 1024 ** 2, highBytes: 1024 ** 3 }
        ],
        checkedAt: 2
      }
    })
  )
  await act(async () => fireEvent.click(screen.getByText('Memory check details')))
  expect(
    screen.getByRole('row', {
      name: 'cgroup usage / throttling limit 1 GiB / 1 GiB 512 MiB / 1 GiB'
    })
  ).toBeTruthy()
  expect(
    screen.getByText('Memory has recovered. Execution still requires your choice.')
  ).toBeTruthy()
  expect(continueExecution).not.toHaveBeenCalled()
  expect(execute).not.toHaveBeenCalled()
  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: 'Manage Notebook resources' }))
  )
  expect(openResources).toHaveBeenCalledWith(
    expect.objectContaining({ projectId: 'project', sessionId: 'session' }),
    expect.any(Function)
  )
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(continueExecution).not.toHaveBeenCalled()
  expect(execute).not.toHaveBeenCalled()
})

it('shows macOS pressure and the remaining recovery window in separate readings', async () => {
  const memory = {
    status: 'pressured',
    reason: 'mac-memory-critical',
    pressureLevel: 'critical',
    source: 'darwin-sysctl-dispatch',
    executionScope: 'darwin:host',
    checkedAt: 1
  } as const
  window.api.notebook.getMemoryPolicyState = vi.fn(async () => ({
    ...memory,
    checkedAt: 2,
    reason: 'mac-memory-recovering',
    pressureLevel: 'normal' as const,
    recoveryRemainingMs: 15_000
  }))
  await act(async () => root.render(<NotebookMemoryNoticeBridge projectId="project" />))
  await act(async () => rejected({ projectId: 'project', sessionId: 'session', memory }))
  await act(async () => fireEvent.click(screen.getByText('Memory check details')))
  expect(
    screen.getByRole('row', {
      name: 'Status Critical memory pressure Waiting for stable memory pressure'
    })
  ).toBeTruthy()
  expect(screen.getByRole('row', { name: /Recovery time remaining.*15/ })).toBeTruthy()
})

it('keeps the Home action unavailable without a local monitor or on remote Web', async () => {
  await act(async () => root.render(<HomeComputeBridge />))
  expect(useNotebookMemoryNoticeStore.getState().openCompute).toBeUndefined()
  await act(async () => root.render(null))
  document.documentElement.setAttribute(WEB_CALLER_LOCATION_ATTRIBUTE, 'remote')
  try {
    window.api.notebook.getProcessMonitor = vi.fn()
    await act(async () => root.render(<HomeComputeBridge />))
    expect(useNotebookMemoryNoticeStore.getState().openCompute).toBeUndefined()
  } finally {
    document.documentElement.removeAttribute(WEB_CALLER_LOCATION_ATTRIBUTE)
  }
})

it('opens live local metrics from Home without a workspace and closes independently of the toast', async () => {
  const read = vi.fn().mockResolvedValue({
    sampledAt: Date.now(),
    processMetricsAvailable: true,
    host: {
      hostname: 'home-host',
      platform: 'darwin',
      cpuCount: 8,
      cpuPercent: 25,
      memoryTotalBytes: 16 * 1024 ** 3,
      memoryUsedBytes: 8 * 1024 ** 3,
      uptimeSeconds: 100
    },
    instances: []
  })
  window.api.notebook.getProcessMonitor = read
  await act(async () =>
    root.render(
      <BottomNoticeStack>
        <HomeComputeBridge />
        <NotebookMemoryPressureNotice />
      </BottomNoticeStack>
    )
  )
  await act(async () =>
    changed({
      hasLiveResources: true,
      memory: {
        status: 'pressured',
        reason: 'mac-memory-warning',
        source: 'darwin-sysctl-dispatch',
        executionScope: 'darwin:host',
        checkedAt: 1,
        pressureLevel: 'warning'
      }
    })
  )
  expect(read).toHaveBeenCalledOnce()
  const toast = screen.getByTestId('notebook-memory-pressure-toast')
  expect(toast.textContent).toContain('25.0%')
  expect(toast.textContent).toContain('8.0 GB / 16.0 GB')
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Open Compute' }))
    await import('./ComputeProcessMonitor')
  })
  expect(screen.queryByTestId('notebook-memory-pressure-toast')).toBeNull()
  const panel = screen.getByRole('dialog', { name: 'Compute' })
  expect(panel.textContent).toContain('home-host')
  expect(panel.textContent).toContain('8.0 GB / 16.0 GB')
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Close' })))
  expect(screen.queryByRole('dialog')).toBeNull()
  await act(async () => root.render(null))
  expect(useNotebookMemoryNoticeStore.getState().openCompute).toBeUndefined()
})

it('keeps the action and skips repeated sampling if local metrics fail', async () => {
  const read = vi.fn().mockRejectedValue(new Error('monitor unavailable'))
  window.api.notebook.getProcessMonitor = read
  await act(async () =>
    root.render(
      <>
        <HomeComputeBridge />
        <NotebookMemoryPressureNotice />
      </>
    )
  )
  for (const checkedAt of [1, 2]) {
    await act(async () =>
      changed({
        hasLiveResources: true,
        memory: {
          status: 'pressured',
          reason: 'mac-memory-warning',
          source: 'darwin-sysctl-dispatch',
          executionScope: 'darwin:host',
          checkedAt,
          pressureLevel: 'warning'
        }
      })
    )
  }
  expect(read).toHaveBeenCalledOnce()
  expect(screen.getByRole('button', { name: 'Open Compute' })).toBeTruthy()
  expect(screen.getByRole('status').textContent).not.toContain('Memory usage')
})

it.each([false, true])(
  'dismisses only the pressure episode that requested Compute (recovered: %s)',
  async (recovered) => {
    let opened: (() => void) | undefined
    await act(async () =>
      root.render(
        <>
          <NotebookMemoryNoticeBridge
            onManage={(_, done) => {
              opened = done
            }}
          />
          <NotebookMemoryPressureNotice />
        </>
      )
    )
    const memory = {
      status: 'pressured',
      reason: 'mac-memory-warning',
      source: 'darwin-sysctl-dispatch',
      executionScope: 'darwin:host',
      checkedAt: 1,
      pressureLevel: 'warning'
    } as const
    await act(async () => changed({ hasLiveResources: true, memory }))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Open Compute' })))
    expect(screen.getByRole('status')).toBeTruthy()
    await act(async () => {
      if (recovered) {
        changed({
          hasLiveResources: true,
          memory: { ...memory, status: 'healthy', pressureLevel: 'normal', checkedAt: 2 }
        })
      }
      changed({ hasLiveResources: true, memory: { ...memory, checkedAt: 3 } })
    })
    expect(opened).toBeDefined()
    await act(async () => opened?.())
    expect(Boolean(screen.queryByRole('status'))).toBe(recovered)
  }
)

it.each(['warning', 'critical'] as const)(
  'dismisses background %s pressure outside the workspace without repeated notices',
  async (pressureLevel) => {
    vi.useFakeTimers()
    try {
      await act(async () =>
        root.render(
          <BottomNoticeStack>
            <NotebookMemoryPressureNotice />
          </BottomNoticeStack>
        )
      )
      expect(window.api.notebook.onMemoryPolicyChanged).toHaveBeenCalledOnce()
      const pressure: NotebookMemoryPolicyChangedEvent = {
        hasLiveResources: true,
        memory: {
          status: 'pressured',
          reason: `mac-memory-${pressureLevel}`,
          source: 'darwin-sysctl-dispatch',
          executionScope: 'darwin:host',
          checkedAt: 1,
          pressureLevel
        }
      }
      await act(async () => changed({ ...pressure, hasLiveResources: false }))
      expect(screen.queryByRole('status')).toBeNull()
      await act(async () => changed(pressure))
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.getByRole('status').closest('[data-bottom-notice-stack]')).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy()
      if (pressureLevel === 'warning') {
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Close' })))
      } else {
        await act(async () => vi.advanceTimersByTime(3000))
        await act(async () =>
          changed({ ...pressure, memory: { ...pressure.memory, checkedAt: 2 } })
        )
        await act(async () => vi.advanceTimersByTime(3000))
      }
      expect(screen.queryByRole('status')).toBeNull()
      await act(async () => changed(pressure))
      expect(screen.queryByRole('status')).toBeNull()
      await act(async () =>
        changed({
          ...pressure,
          memory: { ...pressure.memory, status: 'healthy', pressureLevel: 'normal' }
        })
      )
      await act(async () => changed(pressure))
      expect(screen.getByRole('status')).toBeTruthy()
      await act(async () => changed({ ...pressure, hasLiveResources: false }))
      expect(screen.queryByRole('status')).toBeNull()
      expect(execute).not.toHaveBeenCalled()
      await act(async () => root.render(null))
      expect(unsubscribeMemoryPolicy).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  }
)

it('refreshes visible policy with one request in flight and stops polling after dismissal', async () => {
  let finish!: (value: NotebookMemoryPolicyChangedEvent['memory']) => void
  const getMemoryPolicyState = vi.fn(
    () =>
      new Promise<NotebookMemoryPolicyChangedEvent['memory']>((resolve) => {
        finish = resolve
      })
  )
  window.api.notebook.getMemoryPolicyState = getMemoryPolicyState
  const continueExecution = vi.fn()
  await act(async () =>
    root.render(<NotebookMemoryNoticeBridge projectId="project" onContinue={continueExecution} />)
  )
  vi.useFakeTimers()
  try {
    await act(async () =>
      rejected({
        projectId: 'project',
        sessionId: 'session',
        refusalId: 'poll-r',
        source: 'agent',
        memory: {
          status: 'pressured',
          availableBytes: 512 * 1024 ** 2,
          totalBytes: 8 * 1024 ** 3,
          reason: 'linux-memory-low',
          source: 'linux-procfs',
          executionScope: 'linux:host',
          checkedAt: 1
        }
      })
    )
    expect(getMemoryPolicyState).toHaveBeenCalledWith({ executionScope: 'linux:host' })
    await act(async () => vi.advanceTimersByTimeAsync(20_000))
    expect(getMemoryPolicyState).toHaveBeenCalledTimes(1)
    await act(async () =>
      finish({
        status: 'healthy',
        reason: 'recovered',
        availableBytes: 3 * 1024 ** 3,
        totalBytes: 8 * 1024 ** 3,
        source: 'linux-procfs',
        executionScope: 'linux:host',
        checkedAt: 2
      })
    )
    expect(
      screen.getByText('Memory has recovered. Execution still requires your choice.')
    ).toBeTruthy()
    await act(async () => fireEvent.click(screen.getByText('Memory check details')))
    expect(
      screen.getByRole('row', { name: 'Available RAM / total 512 MiB / 8 GiB 3 GiB / 8 GiB' })
    ).toBeTruthy()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' })))
    await act(async () => vi.advanceTimersByTimeAsync(20_000))
    expect(getMemoryPolicyState).toHaveBeenCalledTimes(1)
    expect(execute).not.toHaveBeenCalled()
    expect(continueExecution).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

it('does not reopen a cancelled refusal when the same blocked intent calls again', async () => {
  await act(async () => root.render(<NotebookMemoryNoticeBridge projectId="project" />))
  const refusal: NotebookMemoryRejectedEvent = {
    projectId: 'project',
    sessionId: 'session',
    source: 'agent',
    refusalId: 'same-intent',
    memory: {
      status: 'unavailable',
      reason: 'memory-component-unavailable',
      source: 'memory-policy',
      executionScope: 'darwin:host',
      checkedAt: 1
    }
  }
  await act(async () => rejected(refusal))
  expect(
    screen.getByRole('dialog', { name: 'Notebook memory checking is unavailable' })
  ).toBeTruthy()
  expect(
    screen.getByText(
      'The memory checking component is unavailable. Update or repair the installation before retrying.'
    )
  ).toBeTruthy()
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' })))
  await act(async () => rejected(refusal))
  expect(screen.queryByRole('dialog')).toBeNull()
  await act(async () => rejected({ ...refusal, refusalId: 'new-intent' }))
  expect(screen.getAllByRole('dialog')).toHaveLength(1)
  expect(execute).not.toHaveBeenCalled()
})

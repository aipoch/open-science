// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { i18next } from '@/i18n'
import type { NotebookRunRecord } from '../../../../shared/notebook'
import { PackageRecoveryProvider } from './PackageRecovery'
import { registerPressureCompute } from '@/stores/notebook-memory-notice-store'
import { WorkspaceActivityGroup } from './WorkspaceActivityGroup'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { stopAutoScroll } = vi.hoisted(() => ({ stopAutoScroll: vi.fn() }))

vi.mock('@/components/ui/message-scroller', () => ({
  MessageScrollerItem: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  useMessageScroller: () => ({ stopAutoScroll })
}))

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  stopAutoScroll.mockReset()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  vi.useRealTimers()
  act(() => root.unmount())
  container.remove()
  await i18next.changeLanguage('en')
})

describe('WorkspaceActivityGroup i18n', () => {
  it('keeps running and failed status visible while details are collapsed', async () => {
    const activities = ['completed', 'in_progress', 'pending', 'failed'].map((status, index) => ({
      id: `summary-${index}`,
      kind: 'tool' as const,
      title: 'Read source',
      status: status as 'completed' | 'in_progress' | 'pending' | 'failed',
      eventIds: [],
      sortIndex: index,
      createdAt: 1,
      updatedAt: 2
    }))
    const render = (): void =>
      root.render(
        <WorkspaceActivityGroup
          group={{ id: 'summary', type: 'activity-group', createdAt: 1, sortIndex: 1, activities }}
          isExpanded={false}
          onToggleGroup={vi.fn()}
          expansionOverrides={{}}
          onToggleRow={vi.fn()}
        />
      )
    await act(async () => render())
    expect(container.textContent).toContain('2 steps remaining')
    expect(container.textContent).toContain('1 failed')
    expect(container.querySelector('.animate-spin')).not.toBeNull()
    expect(container.querySelector('[data-testid="tool-chip"]')).toBeNull()
    activities[1].status = 'completed'
    await act(async () => render())
    expect(container.textContent).toContain('1 step remaining')
    activities[2].status = 'completed'
    await act(async () => render())
    expect(container.textContent).not.toContain('remaining')
    expect(container.querySelector('.animate-spin')).toBeNull()
    expect(container.textContent).toContain('1 failed')
    expect(
      container.querySelector('[data-testid="tool-group-header"]')?.getAttribute('aria-expanded')
    ).toBe('false')
  })

  it('renders active manage_packages progress inside its tool group', () => {
    // Fake only Date: this test needs a frozen clock for the elapsed label, but faking
    // setTimeout/setInterval strands jsdom's requestAnimationFrame and would stall Motion's
    // frameloop for every later collapse-animation assertion in this file.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-08-24T00:02:05Z'))
    const createdAt = Date.now() - 65_000

    act(() => {
      root.render(
        <WorkspaceActivityGroup
          group={{
            id: 'group-packages-1',
            type: 'activity-group',
            createdAt,
            sortIndex: 1,
            activities: [
              {
                id: 'activity-packages-1',
                kind: 'tool',
                title: 'open-science-notebook.manage_packages',
                status: 'in_progress',
                eventIds: [],
                sortIndex: 1,
                createdAt,
                updatedAt: createdAt,
                rawInput: {
                  arguments: {
                    language: 'python',
                    packages: ['numpy', 'pandas'],
                    operation: 'uninstall'
                  }
                }
              }
            ]
          }}
          isExpanded={true}
          onToggleGroup={vi.fn()}
          expansionOverrides={{}}
          onToggleRow={vi.fn()}
        />
      )
    })

    const progress = container.querySelector('[data-testid="manage-packages-progress"]')
    expect(container.querySelector('[data-testid="tool-group"]')?.contains(progress)).toBe(true)
    expect(progress?.textContent).toContain('Removing 2 packages')
    expect(progress?.textContent).toContain('Removing…')
    expect(progress?.textContent).not.toContain('Installing…')
    expect(progress?.textContent).toContain('Python · conda')
    expect(progress?.textContent).toContain('This can take several minutes')
    expect(progress?.textContent).toContain('1:05')
    expect(progress?.querySelectorAll('[data-testid="manage-packages-package-row"]')).toHaveLength(
      2
    )
    expect(progress?.textContent).toContain('numpy')
    expect(progress?.textContent).toContain('pandas')
    expect(progress?.textContent).toContain('PackageStatusVersion')
    expect(progress?.textContent).not.toContain('Notebook · manage_packages')
    expect(progress?.textContent).not.toContain('Running')
    expect(progress?.querySelector('.bg-status-info-foreground')).not.toBeNull()
    expect(container.querySelector('[data-testid="tool-details"]')).toBeNull()
  })

  it('keeps a terminal package row collapsed until the user expands it', () => {
    const onToggleRow = vi.fn()
    act(() => {
      root.render(
        <WorkspaceActivityGroup
          group={{
            id: 'group-packages-collapsed',
            type: 'activity-group',
            createdAt: 1,
            sortIndex: 1,
            activities: [
              {
                id: 'activity-packages-collapsed',
                kind: 'tool',
                title: 'open-science-notebook.manage_packages',
                status: 'completed',
                eventIds: [],
                sortIndex: 1,
                createdAt: 1,
                updatedAt: 8_000,
                rawInput: { language: 'python', packages: ['numpy'] },
                rawOutput: {
                  ok: true,
                  packageChanges: [
                    { name: 'numpy', relationship: 'requested', change: 'installed' }
                  ]
                }
              }
            ]
          }}
          isExpanded={true}
          onToggleGroup={vi.fn()}
          expansionOverrides={{}}
          onToggleRow={onToggleRow}
        />
      )
    })

    expect(container.querySelector('[data-testid="manage-packages-package-row"]')).toBeNull()
    act(() =>
      container
        .querySelector<HTMLButtonElement>('[data-testid="manage-packages-progress"] > button')
        ?.click()
    )
    expect(onToggleRow).toHaveBeenCalledWith('activity-packages-collapsed', true)
  })

  it('keeps the manage_packages presentation after the tool completes', () => {
    act(() => {
      root.render(
        <WorkspaceActivityGroup
          group={{
            id: 'group-packages-completed',
            type: 'activity-group',
            createdAt: 1,
            sortIndex: 1,
            activities: [
              {
                id: 'activity-packages-completed',
                kind: 'tool',
                title: 'open-science-notebook.manage_packages',
                status: 'completed',
                eventIds: [],
                sortIndex: 1,
                createdAt: 1,
                updatedAt: 46_000,
                rawInput: { language: 'r', packages: ['ggplot2'] },
                rawOutput: {
                  structuredContent: {
                    ok: true,
                    needsRestart: true,
                    method: 'conda',
                    environmentName: 'analysis-r',
                    packageChanges: [
                      {
                        name: 'ggplot2',
                        change: 'unchanged',
                        afterVersion: '4.0.3'
                      }
                    ]
                  }
                }
              }
            ]
          }}
          isExpanded={true}
          onToggleGroup={vi.fn()}
          expansionOverrides={{ 'activity-packages-completed': true }}
          onToggleRow={vi.fn()}
        />
      )
    })

    expect(container.querySelector('[data-testid="manage-packages-progress"]')).not.toBeNull()
    expect(container.textContent).toContain('Installed 1 package')
    expect(container.textContent).toContain('R · analysis-r · conda')
    expect(
      container.querySelector('[data-testid="manage-packages-package-status"]')?.textContent
    ).toBe('Unchanged')
    expect(
      container.querySelector('[data-testid="manage-packages-package-version"]')?.textContent
    ).toBe('4.0.3')
    expect(container.textContent).toContain('Installed R packages need a kernel restart to load.')
    expect(container.textContent).not.toContain('Completed')
    expect(container.querySelector('.text-status-warning-foreground')).not.toBeNull()
    expect(container.querySelector('.bg-status-warning-foreground')).toBeNull()
    expect(container.textContent).not.toContain('manage_packages()')
  })

  it.each([
    ['python', false],
    ['python', true],
    ['r', false],
    ['r', true]
  ] as const)(
    'does not invent an installer for satisfied %s packages (compacted: %s)',
    (language, compacted) => {
      const name = language === 'python' ? 'numpy' : 'ggplot2'
      act(() => {
        root.render(
          <WorkspaceActivityGroup
            group={{
              id: 'satisfied-group',
              type: 'activity-group',
              createdAt: 1,
              sortIndex: 1,
              activities: [
                {
                  id: 'satisfied',
                  kind: 'tool',
                  title: 'open-science-notebook.manage_packages',
                  status: 'completed',
                  eventIds: [],
                  sortIndex: 1,
                  createdAt: 1,
                  updatedAt: 100,
                  rawInput: { language, packages: [name] },
                  rawOutput: {
                    structuredContent: {
                      ok: true,
                      needsRestart: false,
                      ...(compacted ? {} : { attempts: [] }),
                      environmentName: 'analysis',
                      packageChanges: [
                        {
                          name,
                          relationship: 'requested',
                          change: 'unchanged',
                          afterVersion: '2.0'
                        }
                      ]
                    }
                  }
                }
              ]
            }}
            isExpanded={true}
            onToggleGroup={vi.fn()}
            expansionOverrides={{ satisfied: true }}
            onToggleRow={vi.fn()}
          />
        )
      })
      expect(container.textContent).toContain(
        language === 'python' ? 'Python · analysis' : 'R · analysis'
      )
      expect(container.textContent).not.toContain('conda')
      expect(container.textContent).not.toContain('kernel restart')
      expect(
        container.querySelector('[data-testid="manage-packages-package-status"]')?.textContent
      ).toBe('Unchanged')
      expect(
        container.querySelector('[data-testid="manage-packages-package-version"]')?.textContent
      ).toBe('2.0')
    }
  )

  it('shows the version transition for an updated package', () => {
    act(() => {
      root.render(
        <WorkspaceActivityGroup
          group={{
            id: 'group-packages-updated',
            type: 'activity-group',
            createdAt: 1,
            sortIndex: 1,
            activities: [
              {
                id: 'activity-packages-updated',
                kind: 'tool',
                title: 'open-science-notebook.manage_packages',
                status: 'completed',
                eventIds: [],
                sortIndex: 1,
                createdAt: 1,
                updatedAt: 8_000,
                rawInput: { language: 'python', packages: ['pandas'], usePip: true },
                rawOutput: {
                  ok: true,
                  needsRestart: false,
                  method: 'pip',
                  environmentName: 'analysis',
                  packageChanges: [
                    {
                      name: 'pandas',
                      change: 'updated',
                      beforeVersion: '2.2.2',
                      afterVersion: '2.3.1'
                    }
                  ]
                }
              }
            ]
          }}
          isExpanded={true}
          onToggleGroup={vi.fn()}
          expansionOverrides={{ 'activity-packages-updated': true }}
          onToggleRow={vi.fn()}
        />
      )
    })

    expect(container.textContent).toContain('Python · analysis · pip')
    expect(
      container.querySelector('[data-testid="manage-packages-package-status"]')?.textContent
    ).toBe('Updated')
    expect(
      container.querySelector('[data-testid="manage-packages-package-version"]')?.textContent
    ).toBe('2.2.2 → 2.3.1')
    expect(container.querySelector('.install-progress-indeterminate')).toBeNull()
  })

  it('uses removal-specific restart guidance after an R uninstall', () => {
    act(() => {
      root.render(
        <WorkspaceActivityGroup
          group={{
            id: 'group-packages-removed',
            type: 'activity-group',
            createdAt: 1,
            sortIndex: 1,
            activities: [
              {
                id: 'activity-packages-removed',
                kind: 'tool',
                title: 'open-science-notebook.manage_packages',
                status: 'completed',
                eventIds: [],
                sortIndex: 1,
                createdAt: 1,
                updatedAt: 8_000,
                rawInput: { language: 'r', packages: ['ggplot2'], operation: 'uninstall' },
                rawOutput: {
                  structuredContent: {
                    ok: true,
                    needsRestart: true,
                    method: 'conda',
                    environmentName: 'analysis-r',
                    packageChanges: [
                      {
                        name: 'ggplot2',
                        change: 'removed',
                        beforeVersion: '4.0.3'
                      }
                    ]
                  }
                }
              }
            ]
          }}
          isExpanded={true}
          onToggleGroup={vi.fn()}
          expansionOverrides={{ 'activity-packages-removed': true }}
          onToggleRow={vi.fn()}
        />
      )
    })

    expect(container.textContent).toContain('Removed 1 package')
    expect(container.textContent).toContain('Removed R packages need a kernel restart to unload.')
    expect(container.textContent).not.toContain(
      'Installed R packages need a kernel restart to load.'
    )
  })

  it('shows a verified GitHub package and keeps related changes collapsed', () => {
    act(() => {
      root.render(
        <WorkspaceActivityGroup
          group={{
            id: 'group-packages-github',
            type: 'activity-group',
            createdAt: 1,
            sortIndex: 1,
            activities: [
              {
                id: 'activity-packages-github',
                kind: 'tool',
                title: 'open-science-notebook.manage_packages',
                status: 'completed',
                eventIds: [],
                sortIndex: 1,
                createdAt: 1,
                updatedAt: 8_000,
                rawInput: {
                  language: 'r',
                  packages: ['tidyverse/ggplot2@main'],
                  installer: 'github'
                },
                rawOutput: {
                  structuredContent: {
                    ok: true,
                    needsRestart: true,
                    method: 'github',
                    environmentName: 'analysis-r',
                    packageChanges: [
                      {
                        name: 'ggplot2',
                        relationship: 'requested',
                        change: 'installed',
                        afterVersion: '4.0.0.9000',
                        source: {
                          type: 'github',
                          repository: 'tidyverse/ggplot2',
                          ref: 'main',
                          commit: 'a7b92f1'
                        }
                      },
                      {
                        name: 'S7',
                        relationship: 'unattributed',
                        change: 'updated',
                        beforeVersion: '0.1.0',
                        afterVersion: '0.2.0'
                      }
                    ]
                  }
                }
              }
            ]
          }}
          isExpanded={true}
          onToggleGroup={vi.fn()}
          expansionOverrides={{ 'activity-packages-github': true }}
          onToggleRow={vi.fn()}
        />
      )
    })

    const progress = container.querySelector('[data-testid="manage-packages-progress"]')
    expect(progress?.textContent).toContain('R · analysis-r · GitHub')
    expect(progress?.textContent).toContain('ggplot2')
    expect(progress?.textContent).toContain('4.0.0.9000')
    expect(progress?.textContent).toContain('tidyverse/ggplot2@main')
    expect(progress?.querySelectorAll('[data-testid="manage-packages-package-row"]')).toHaveLength(
      1
    )
    expect(progress?.textContent).toContain('Related changes')
    expect(progress?.querySelector('details')?.hasAttribute('open')).toBe(false)
    expect(
      progress?.querySelector('[data-testid="manage-packages-related-row"]')?.textContent
    ).toContain('S7')
  })

  it('matches an exact Python request to its verified package change', () => {
    act(() => {
      root.render(
        <WorkspaceActivityGroup
          group={{
            id: 'group-packages-exact-version',
            type: 'activity-group',
            createdAt: 1,
            sortIndex: 1,
            activities: [
              {
                id: 'activity-packages-exact-version',
                kind: 'tool',
                title: 'open-science-notebook.manage_packages',
                status: 'completed',
                eventIds: [],
                sortIndex: 1,
                createdAt: 1,
                updatedAt: 8_000,
                rawInput: { language: 'python', packages: ['numpy==2.0.0'] },
                rawOutput: {
                  ok: true,
                  packageChanges: [
                    {
                      name: 'numpy',
                      relationship: 'requested',
                      change: 'installed',
                      afterVersion: '2.0.0'
                    }
                  ]
                }
              }
            ]
          }}
          isExpanded={true}
          onToggleGroup={vi.fn()}
          expansionOverrides={{ 'activity-packages-exact-version': true }}
          onToggleRow={vi.fn()}
        />
      )
    })

    const rows = container.querySelectorAll('[data-testid="manage-packages-package-row"]')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.textContent).toContain('numpy')
    expect(rows[0]?.textContent).toContain('2.0.0')
  })

  const prepare = vi.fn()
  const exportDiagnostics = vi.fn()
  const session = { sessionId: '405', projectId: 'project', workspaceCwd: 'C:/project' }
  const controls = { session, prepare, exportDiagnostics }
  const button = (name: string): HTMLButtonElement | undefined =>
    Array.from(container.querySelectorAll('button')).find((b) => b.textContent === name)

  const renderInstall = (
    rawOutput: unknown,
    status: 'completed' | 'in_progress' = 'completed',
    cancelled = false,
    operation = 'install',
    recovery?: React.ComponentProps<typeof PackageRecoveryProvider>['value']
  ): void => {
    act(() =>
      root.render(
        <PackageRecoveryProvider value={recovery}>
          <WorkspaceActivityGroup
            group={{
              id: 'packages',
              type: 'activity-group',
              createdAt: 1,
              sortIndex: 1,
              activities: [
                {
                  id: 'install',
                  kind: 'tool',
                  title: 'open-science-notebook.manage_packages',
                  status,
                  eventIds: [],
                  sortIndex: 1,
                  createdAt: 1,
                  updatedAt: 2,
                  ...(cancelled ? { toolDisposition: 'cancelled' as const } : {}),
                  rawInput: { language: 'python', packages: ['boltons==24.0.0'], operation },
                  rawOutput
                }
              ]
            }}
            isExpanded
            onToggleGroup={vi.fn()}
            expansionOverrides={{ install: true }}
            onToggleRow={vi.fn()}
          />
        </PackageRecoveryProvider>
      )
    )
  }

  const refusal = {
    ok: false,
    reason: 'kernel_cleanup_unverified',
    installerStarted: false,
    needsRestart: false,
    target: {
      language: 'python',
      selection: 'implicit-default',
      runtimeSource: 'managed',
      environmentName: 'default-python',
      label: 'Python',
      runtimeId: 'C:/python.exe'
    },
    error: '230 64d14ddb-2e78-4705-81ee-58fdb1a3676f token=secret print(private)'
  }

  it('ends progress on a refused install and keeps private diagnostics out of the card', () => {
    renderInstall({ structuredContent: refusal }, 'in_progress')
    expect(container.textContent).toContain('Installation has not started')
    expect(container.textContent).toContain('default-python')
    expect(container.textContent).toContain('24.0.0')
    expect(container.innerHTML).not.toMatch(
      /230|64d14ddb|secret|private|Installing|install-progress-indeterminate/
    )
  })

  it('explains unreadable records without claiming a conflict, and dismissal keeps the refusal', () => {
    renderInstall({ ...refusal, reason: 'kernel_record_unreadable' })
    expect(container.textContent).toContain('The kernel record could not be read.')
    expect(container.textContent).not.toMatch(/Open Compute|Recheck|Runtimes/)
    const close = container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')
    expect(close).toBeTruthy()
    act(() => close?.click())
    expect(container.textContent).not.toContain('The kernel record could not be read.')
    expect(container.textContent).toContain('Installation has not started')
    expect(container.innerHTML).not.toMatch(/64d14ddb|secret|private/)
  })

  it('opens diagnostics and exposes local Compute only for confirmed conflicts with monitor access', () => {
    const open = vi.fn()
    const unregister = registerPressureCompute(open)
    try {
      vi.stubGlobal('api', { notebook: { getProcessMonitor: vi.fn() } })
      renderInstall(refusal, 'completed', false, 'install', controls)
      expect(button('Open Compute')).toBeUndefined()
      button('Export diagnostics')?.click()
      expect(exportDiagnostics).toHaveBeenCalledOnce()
      renderInstall(
        { ...refusal, reason: 'kernel_in_use' },
        'completed',
        false,
        'install',
        controls
      )
      button('Open Compute')?.click()
      expect(open).toHaveBeenCalledOnce()
      vi.stubGlobal('api', {})
      renderInstall(
        { ...refusal, reason: 'kernel_in_use' },
        'completed',
        false,
        'install',
        controls
      )
      expect(button('Open Compute')).toBeUndefined()
    } finally {
      unregister()
      vi.unstubAllGlobals()
    }
  })

  const runtime = {
    language: 'python',
    envId: 'C:/python.exe',
    label: 'default-python',
    runnable: true,
    provenance: 'app-managed'
  }
  const enablement = { enabled: {}, installAuthorized: {} }
  const stubRuntime = (): {
    state: ReturnType<typeof vi.fn>
    listEnvironments: ReturnType<typeof vi.fn>
  } => {
    const state = vi.fn().mockResolvedValue({ sessionId: '405' })
    const listEnvironments = vi.fn().mockResolvedValue({ python: [runtime] })
    vi.stubGlobal('api', {
      notebook: { state },
      runtime: { listEnvironments, getEnablement: async () => enablement }
    })
    return { state, listEnvironments }
  }

  it.each([false, true])('renders CodeBuddy text blocks (encoded: %s)', (encoded) => {
    stubRuntime()
    const wrap = (result: unknown): unknown => {
      const blocks = [{ type: 'text', text: JSON.stringify(result) }]
      return encoded ? JSON.stringify(blocks) : blocks
    }
    try {
      renderInstall(wrap(refusal), 'completed', false, 'install', controls)
      expect(container.textContent).toContain('Installation has not started')
      expect(button('Recheck')).toBeTruthy()
      expect(button('Export diagnostics')).toBeTruthy()
      expect(container.textContent).not.toMatch(/secret|private|installerStarted/)
      renderInstall(
        wrap({ ok: true, needsRestart: false, method: 'pip', environmentName: 'default-python' })
      )
      expect(container.textContent).toContain('Installed')
      expect(container.textContent).not.toContain('needsRestart')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('accepts the same managed default bound by the first Notebook execution', async () => {
    const { state } = stubRuntime()
    prepare.mockClear()
    try {
      const binding = { ...runtime, runtimeId: runtime.envId, source: 'managed' }
      state.mockResolvedValue({ sessionId: '405', runtimeBindings: { python: binding } })
      renderInstall(refusal, 'completed', false, 'install', controls)
      await act(async () => button('Recheck')?.click())
      expect(button('default-python')).toBeTruthy()
      state.mockResolvedValue({
        sessionId: '405',
        runtimeBindings: { python: { ...binding, status: 'revoking' } }
      })
      await act(async () => button('default-python')?.click())
      expect(prepare).not.toHaveBeenCalled()
      expect(container.textContent).toContain('This environment is unavailable.')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('checks the binding and prepares one exact request for review despite double clicks', async () => {
    const { state } = stubRuntime()
    prepare.mockClear()
    try {
      renderInstall(
        { content: [{ type: 'text', text: JSON.stringify(refusal) }] },
        'completed',
        false,
        'install',
        controls
      )
      await act(async () => {
        button('Recheck')?.click()
        button('Recheck')?.click()
      })
      expect(state).toHaveBeenCalledOnce()
      expect(prepare).not.toHaveBeenCalled()
      await act(async () => {
        button('default-python')?.click()
        button('default-python')?.click()
      })
      expect(prepare).toHaveBeenCalledOnce()
      expect(prepare.mock.calls[0][0]).toContain('boltons==24.0.0')
      expect(prepare.mock.calls[0][0]).not.toMatch(/python.exe|manage_packages|[{}]/)
      expect(prepare.mock.calls[0][1]).toContain('C:/python.exe')
      expect(prepare.mock.calls[0][2]).toEqual({ language: 'python', runtimeId: 'C:/python.exe' })
      expect(prepare.mock.calls[0][0]).not.toMatch(/secret|private|64d14ddb/)
      state.mockResolvedValue({
        sessionId: '405',
        runtimeBindings: { python: { runtimeId: 'changed' } }
      })
      await act(async () => button('default-python')?.click())
      expect(prepare).toHaveBeenCalledOnce()
      expect(container.textContent).toContain('This environment is unavailable.')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('offers only usable alternatives, warns before switching and drops late checks on cancellation', async () => {
    const { state, listEnvironments } = stubRuntime()
    prepare.mockClear()
    const other = {
      ...runtime,
      label: 'analysis',
      envId: 'D:/analysis/python.exe',
      provenance: 'agent-created'
    }
    listEnvironments.mockResolvedValue({
      python: [
        runtime,
        other,
        { ...other, label: 'offline', runnable: false, envId: 'offline' },
        { ...other, label: 'private', provenance: 'user-own', envId: 'private' }
      ]
    })
    try {
      renderInstall(refusal, 'completed', false, 'install', controls)
      await act(async () => button('Recheck')?.click())
      expect(button('Runtimes')).toBeTruthy()
      expect(button('private')).toBeUndefined()
      expect(button('offline')).toBeUndefined()
      expect(container.textContent).toContain(
        'Switching may restart the kernel and clear in-memory variables.'
      )
      expect(prepare).not.toHaveBeenCalled()
      await act(async () => button('analysis')?.click())
      expect(prepare.mock.calls[0][1]).toContain('D:/analysis/python.exe')
      expect(prepare.mock.calls[0][2]).toEqual({
        language: 'python',
        runtimeId: 'D:/analysis/python.exe'
      })
      expect(prepare.mock.calls[0][1]).toContain('notebook_bind_runtime')
      expect(prepare.mock.calls[0][0]).toContain('boltons==24.0.0')
      let finish!: () => void
      state.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = () => resolve({ sessionId: '405' })
        })
      )
      const selected = button('analysis')!
      act(() => selected.click())
      expect(selected.getAttribute('aria-busy')).toBe('true')
      expect(selected.querySelector('.button-feedback')?.textContent).toBe('Checking…')
      expect(button('Recheck')?.getAttribute('aria-busy')).toBe('false')
      renderInstall(refusal, 'completed', true, 'install', controls)
      await act(async () => finish())
      expect(prepare).toHaveBeenCalledOnce()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('treats the exact legacy cleanup error as unverified and preserves a real installer failure', () => {
    renderInstall({
      ok: false,
      error: 'Notebook processes using this environment could not be stopped.'
    })
    expect(container.textContent).toContain(
      'Could not verify whether the kernel released this environment.'
    )
    expect(container.textContent).not.toMatch(/Open Compute|Installing|Installed/)
    renderInstall({
      ok: false,
      method: 'pip',
      attempts: [{ status: 'failed' }],
      error: 'Network unreachable'
    })
    expect(container.textContent).toContain('Installer failed')
    expect(container.textContent).toContain('Network unreachable')
  })

  it('identifies a refused removal without showing installation status', () => {
    renderInstall(refusal, 'completed', false, 'uninstall')
    expect(container.textContent).toContain('Removal has not started')
    expect(container.textContent).not.toMatch(/Install|Removing|Removed|secret/)
  })

  it('preserves ordinary install progress until an explicit check signal', () => {
    renderInstall(undefined, 'in_progress')
    expect(container.textContent).toContain('Installing 1 package')
    renderInstall({ installerStarted: false }, 'in_progress')
    expect(container.textContent).toContain('Checking environment…')
  })

  it('distinguishes missing receipts, verification failure and late success after cancellation', () => {
    renderInstall('Tool call finished')
    expect(container.textContent).toContain('Installation unconfirmed')
    expect(container.textContent).not.toMatch(/Installed|Open Compute/)
    renderInstall({
      ok: false,
      failureStage: 'verification',
      error: 'Inventory unavailable'
    })
    expect(container.textContent).toContain('Package verification failed')
    renderInstall({ ok: true, environmentName: 'analysis' }, 'completed', true)
    expect(container.textContent).not.toMatch(/Installed|Recheck/)
  })

  it('renders a completed tool with ok false as a package failure', () => {
    act(() => {
      root.render(
        <WorkspaceActivityGroup
          group={{
            id: 'group-packages-failed-result',
            type: 'activity-group',
            createdAt: 1,
            sortIndex: 1,
            activities: [
              {
                id: 'activity-packages-failed-result',
                kind: 'tool',
                title: 'open-science-notebook.manage_packages',
                status: 'completed',
                eventIds: [],
                sortIndex: 1,
                createdAt: 1,
                updatedAt: 8_000,
                rawInput: { language: 'python', packages: ['numpy'] },
                rawOutput: {
                  structuredContent: {
                    ok: false,
                    needsRestart: false,
                    method: 'conda',
                    environmentName: 'analysis',
                    error: 'The analysis environment is read-only.'
                  }
                }
              }
            ]
          }}
          isExpanded={true}
          onToggleGroup={vi.fn()}
          expansionOverrides={{ 'activity-packages-failed-result': true }}
          onToggleRow={vi.fn()}
        />
      )
    })

    const progress = container.querySelector('[data-testid="manage-packages-progress"]')
    expect(progress?.textContent).toContain('Installation failed')
    expect(progress?.textContent).toContain('The analysis environment is read-only.')
    expect(progress?.querySelector('.text-status-failure-foreground')).not.toBeNull()
    expect(progress?.querySelector('.text-status-success-foreground')).toBeNull()
    expect(progress?.querySelector('.install-progress-indeterminate')).toBeNull()
  })

  it('keeps every requested package visible when only some have change records', () => {
    act(() => {
      root.render(
        <WorkspaceActivityGroup
          group={{
            id: 'group-packages-partial-failure',
            type: 'activity-group',
            createdAt: 1,
            sortIndex: 1,
            activities: [
              {
                id: 'activity-packages-partial-failure',
                kind: 'tool',
                title: 'open-science-notebook.manage_packages',
                status: 'failed',
                eventIds: [],
                sortIndex: 1,
                createdAt: 1,
                updatedAt: 8_000,
                rawInput: { language: 'python', packages: ['numpy', 'missingpkg'] },
                rawOutput: {
                  ok: false,
                  method: 'conda',
                  packageChanges: [
                    {
                      name: 'numpy',
                      relationship: 'requested',
                      change: 'installed',
                      afterVersion: '2.1.0'
                    }
                  ]
                }
              }
            ]
          }}
          isExpanded={true}
          onToggleGroup={vi.fn()}
          expansionOverrides={{ 'activity-packages-partial-failure': true }}
          onToggleRow={vi.fn()}
        />
      )
    })

    const rows = container.querySelectorAll('[data-testid="manage-packages-package-row"]')
    expect(rows).toHaveLength(2)
    expect(rows[0]?.textContent).toContain('numpy')
    expect(rows[0]?.textContent).toContain('Installed')
    expect(rows[1]?.textContent).toContain('missingpkg')
    expect(rows[1]?.textContent).toContain('Failed')
  })

  it('preserves a plain-text package failure detail', () => {
    act(() => {
      root.render(
        <WorkspaceActivityGroup
          group={{
            id: 'group-packages-plain-failure',
            type: 'activity-group',
            createdAt: 1,
            sortIndex: 1,
            activities: [
              {
                id: 'activity-packages-plain-failure',
                kind: 'tool',
                title: 'open-science-notebook.manage_packages',
                status: 'failed',
                eventIds: [],
                sortIndex: 1,
                createdAt: 1,
                updatedAt: 8_000,
                rawInput: { language: 'python', packages: ['numpy'] },
                rawOutput: 'PackagesNotFoundError: numpy is unavailable for this environment.'
              }
            ]
          }}
          isExpanded={true}
          onToggleGroup={vi.fn()}
          expansionOverrides={{ 'activity-packages-plain-failure': true }}
          onToggleRow={vi.fn()}
        />
      )
    })

    const progress = container.querySelector('[data-testid="manage-packages-progress"]')
    expect(progress?.textContent).toContain(
      'PackagesNotFoundError: numpy is unavailable for this environment.'
    )
  })

  it('pauses following before toggling the group height', () => {
    const onToggleGroup = vi.fn()
    act(() => {
      root.render(
        <WorkspaceActivityGroup
          group={{
            id: 'group-anchor-1',
            type: 'activity-group',
            createdAt: 1,
            sortIndex: 1,
            activities: [
              {
                id: 'activity-anchor-1',
                kind: 'tool',
                title: 'Bash',
                status: 'completed',
                eventIds: [],
                sortIndex: 1,
                createdAt: 1,
                updatedAt: 2,
                toolKind: 'execute',
                providerToolName: 'bash',
                rawInput: { command: 'pwd' },
                rawOutput: 'done'
              }
            ]
          }}
          isExpanded={false}
          onToggleGroup={onToggleGroup}
          expansionOverrides={{}}
          onToggleRow={vi.fn()}
        />
      )
    })

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="tool-group-header"]')?.click()
    })

    expect(stopAutoScroll).toHaveBeenCalledWith()
    expect(stopAutoScroll.mock.invocationCallOrder[0]).toBeLessThan(
      onToggleGroup.mock.invocationCallOrder[0]!
    )
  })

  it('re-renders a completed group when the interface language changes', async () => {
    act(() => {
      root.render(
        <WorkspaceActivityGroup
          group={{
            id: 'group-1',
            type: 'activity-group',
            createdAt: 1,
            sortIndex: 1,
            activities: [
              {
                id: 'activity-1',
                kind: 'tool',
                title: 'Bash',
                status: 'completed',
                eventIds: [],
                sortIndex: 1,
                createdAt: 1,
                updatedAt: 2,
                toolKind: 'execute',
                providerToolName: 'bash',
                rawInput: { command: 'pwd' },
                rawOutput: 'done'
              }
            ]
          }}
          isExpanded={true}
          onToggleGroup={vi.fn()}
          expansionOverrides={{ 'activity-1': true }}
          onToggleRow={vi.fn()}
        />
      )
    })

    expect(container.textContent).toContain('Ran a command')
    expect(container.textContent).toContain('Command')
    expect(container.textContent).toContain('Output')
    await act(async () => i18next.changeLanguage('zh-Hans'))
    expect(container.textContent).toContain('运行了一个命令')
    expect(container.textContent).toContain('命令')
    expect(container.textContent).toContain('输出')
    expect(container.textContent).not.toContain('Ran a command')
    expect(container.textContent).not.toContain('Command')
  })

  it('keeps notebook figures inside the expanded tool row', async () => {
    const activity = {
      id: 'activity-notebook-1',
      kind: 'tool' as const,
      title: 'Render plot',
      status: 'completed' as const,
      eventIds: [],
      sortIndex: 1,
      createdAt: 1,
      updatedAt: 2,
      toolKind: 'execute' as const,
      providerToolName: 'mcp__open-science-notebook__notebook_execute',
      executionInvocationId: 'invocation-1',
      rawInput: { code: 'plot(1:3)', kernelKind: 'r' },
      rawOutput: { runId: 'run-figure-1', status: 'completed' }
    }
    const group = {
      id: 'group-notebook-1',
      type: 'activity-group' as const,
      createdAt: 1,
      sortIndex: 1,
      activities: [activity]
    }
    const run: NotebookRunRecord = {
      runId: 'run-figure-1',
      executionInvocationId: 'invocation-1',
      cellId: 'cell-1',
      source: 'agent',
      kernelKind: 'r',
      script: 'plot(1:3)',
      status: 'completed',
      startedAt: 1,
      endedAt: 2,
      text: { stdout: '', stderr: '', traceback: '', plain: [] },
      outputs: [{ type: 'display', data: { 'image/png': 'QUJD' } }],
      artifacts: [],
      workingFiles: []
    }
    const renderGroup = (isExpanded: boolean): void => {
      root.render(
        <WorkspaceActivityGroup
          group={group}
          isExpanded={isExpanded}
          onToggleGroup={vi.fn()}
          expansionOverrides={{ [activity.id]: isExpanded }}
          onToggleRow={vi.fn()}
          notebookRunsById={new Map([[run.runId, run]])}
        />
      )
    }

    act(() => renderGroup(true))

    expect(container.querySelector('[data-testid="tool-details"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="notebook-tool-figure-button"]')).not.toBeNull()
    expect(container.textContent).toContain('1 figure · done')

    act(() => renderGroup(false))

    // The collapse animation keeps the panel mounted during its exit; assert the settled state.
    await waitFor(() =>
      expect(container.querySelector('[data-testid="notebook-tool-figure-button"]')).toBeNull()
    )
  })
})

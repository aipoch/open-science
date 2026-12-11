// @vitest-environment jsdom
import { act } from 'react'
import { fireEvent } from '@testing-library/react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { StoragePanel } from './StoragePanel'
import { createInitialSettingsState, useSettingsStore } from '@/stores/settings-store'
import { useStorageInfoStore } from '@/stores/storage-info-store'
import type { EnvironmentCheckResult } from '../../../../shared/settings'
import type { StorageInfo } from '../../../../shared/storage'

let container: HTMLDivElement
let root: Root

const environment = (checks: EnvironmentCheckResult['checks']): EnvironmentCheckResult => ({
  checkedAt: 1,
  platform: 'darwin',
  architecture: 'arm64',
  checks,
  ready: checks.every((check) => check.status !== 'failed'),
  canAutoInstall: false,
  agentFrameworkId: 'claude-code',
  runtime: { found: false }
})

// Richer usage sample matching the brief: two zero-byte categories, and a runtime category with
// expandable children (mirrors the mock's "Conda environments" breakdown).
const richInfo: StorageInfo = {
  dataRoot: '/home/u/.open-science',
  isDefault: true,
  defaultDataRoot: '/home/u/.open-science',
  defaultParent: '/home/u',
  dataRootMissing: false,
  legacyDataMovePrompt: false,
  cleanupPending: false,
  canAutoSelectDataDrive: false,
  usage: {
    categories: [
      { key: 'artifacts', bytes: 22_700_000 },
      { key: 'compute', bytes: 125 },
      {
        key: 'runtime',
        bytes: 3_700_000_000,
        children: [
          { name: 'python', bytes: 58_400_000 },
          { name: 'r', bytes: 25_500_000 }
        ]
      },
      { key: 'uploads', bytes: 0 },
      { key: 'notebooks', bytes: 0 },
      { key: 'execution-file-evidence', bytes: 8_300_000 },
      {
        key: 'workspaces',
        bytes: 17,
        children: [{ name: 'workspace-id', bytes: 17 }]
      }
    ],
    totalBytes: 3_731_000_125,
    // Main's move estimate: the 8.3 MB of evidence blobs hard-linked to artifacts count once, so it
    // is smaller than the 31.0 MB sum of the non-runtime rows.
    migratableBytes: 22_700_142
  },
  availableBytes: 530_600_000_000
}

const clickButton = (matcher: (button: HTMLButtonElement) => boolean): void => {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(matcher)
  act(() => {
    button?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

// The move editor is collapsed behind the header "Change location" button + a warning-confirm step.
// Opening it: click the header button, then "Continue" in the warning dialog (rendered in a portal).
const openEditor = async (): Promise<void> => {
  await act(async () => {
    Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Change location')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await Promise.resolve()
  })
  await act(async () => {
    Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Continue')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await Promise.resolve()
  })
}

beforeEach(() => {
  vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Open-Science Electron')
  useSettingsStore.setState(createInitialSettingsState())
  useStorageInfoStore.setState({
    status: null,
    info: null,
    scannedAt: null,
    isLoading: false,
    isRefreshing: false,
    loadError: undefined
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)

  ;(window as unknown as { api: unknown }).api = {
    platform: 'darwin',
    localFs: {
      openPath: vi.fn().mockResolvedValue('')
    },
    storage: {
      getStatus: vi.fn().mockResolvedValue({
        dataRoot: '/home/u/.open-science',
        isDefault: true,
        defaultDataRoot: '/home/u/.open-science',
        defaultParent: '/home/u',
        dataRootMissing: false,
        legacyDataMovePrompt: false,
        cleanupPending: false
      }),
      getInfo: vi.fn().mockResolvedValue({
        dataRoot: '/home/u/.open-science',
        isDefault: true,
        defaultDataRoot: '/home/u/.open-science',
        defaultParent: '/home/u',
        dataRootMissing: false,
        legacyDataMovePrompt: false,
        cleanupPending: false,
        canAutoSelectDataDrive: false,
        usage: { categories: [], totalBytes: 35_600_000 },
        availableBytes: 500_000_000_000
      }),
      revealAppStorage: vi.fn().mockResolvedValue({ revealed: true }),
      pickDirectory: vi.fn().mockResolvedValue(null),
      inspectDataRoot: vi
        .fn()
        .mockResolvedValue({ kind: 'move', dataRoot: '/mnt/data/OpenScience' }),
      setDataRootAndRelaunch: vi.fn().mockResolvedValue({ ok: true }),
      detectActive: vi.fn().mockResolvedValue([]),
      migrate: vi.fn().mockResolvedValue({ ok: true, cleanupPending: false }),
      cancelMigrate: vi.fn().mockResolvedValue(undefined),
      commitAndRelaunch: vi.fn().mockResolvedValue({ ok: true, cleanupPending: false }),
      discardMigratedCopy: vi.fn().mockResolvedValue({ ok: true }),
      onProgress: vi.fn(() => () => {})
    }
  }
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
  delete (window as unknown as { api?: unknown }).api
  vi.restoreAllMocks()
})

describe('StoragePanel', () => {
  it('warns about a historical spaced root and lets the user cancel without changing it', async () => {
    const dataRoot = '/Users/test/Library/Application Support/OpenScience'
    vi.mocked(window.api.storage.getInfo).mockResolvedValue({ ...richInfo, dataRoot })
    vi.mocked(window.api.storage.getStatus).mockResolvedValue({ ...richInfo, dataRoot })
    await act(async () => root.render(<StoragePanel />))
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'The current data location contains spaces'
    )
    expect(container.textContent).toContain('keep the current location')
    await act(async () => clickButton((button) => button.textContent === 'Change location'))
    const dialog = document.body.querySelector('[role="alertdialog"]')!
    await act(async () => {
      Array.from(dialog.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent === 'Cancel')!
        .click()
    })
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
    expect(container.querySelector('[aria-label="Data root path"]')?.textContent).toBe(dataRoot)
    expect(window.api.storage.migrate).not.toHaveBeenCalled()
    expect(window.api.storage.setDataRootAndRelaunch).not.toHaveBeenCalled()
    expect(window.api.storage.commitAndRelaunch).not.toHaveBeenCalled()
  })

  it('does not warn about spaced Windows data roots', async () => {
    Object.assign(window.api, { platform: 'win32' })
    const dataRoot = 'C:\\Users\\Test User\\Open-Science'
    vi.mocked(window.api.storage.getInfo).mockResolvedValue({ ...richInfo, dataRoot })
    vi.mocked(window.api.storage.getStatus).mockResolvedValue({ ...richInfo, dataRoot })
    await act(async () => root.render(<StoragePanel />))
    expect(container.textContent).not.toContain('The current data location contains spaces')
  })

  const renderEditor = async (): Promise<void> => {
    vi.mocked(window.api.storage.getInfo).mockResolvedValue({ ...richInfo, isDefault: false })
    await act(async () => root.render(<StoragePanel />))
    await openEditor()
  }
  const browse = async (): Promise<void> => {
    await act(async () => clickButton((button) => button.textContent?.trim() === 'Browse…'))
  }
  const confirmAdopt = async (): Promise<void> => {
    await act(async () => clickButton((button) => button.textContent?.trim() === 'Use this folder'))
    await act(async () => {
      const dialog = document.body.querySelector('[role="alertdialog"]')!
      Array.from(dialog.querySelectorAll('button'))
        .find((button) => button.textContent?.trim() === 'Use this folder')!
        .click()
    })
  }

  it('reports inspection rejection, preserves the input and allows a fresh inspection', async () => {
    vi.mocked(window.api.storage.pickDirectory).mockResolvedValue('/candidate')
    vi.mocked(window.api.storage.inspectDataRoot).mockRejectedValueOnce(
      new Error('IPC unavailable')
    )
    await renderEditor()
    await browse()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Could not check this folder. Try again.'
    )
    expect(container.querySelector('input')?.value).toBe('/candidate')
    expect(
      Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent === 'Change location'
      )?.disabled
    ).toBe(true)
    await browse()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(
      Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent === 'Change location'
      )?.disabled
    ).toBe(false)
  })

  it('reports picker rejection and permits another browse', async () => {
    vi.mocked(window.api.storage.pickDirectory)
      .mockRejectedValueOnce(new Error('IPC unavailable'))
      .mockResolvedValueOnce('/candidate')
    await renderEditor()
    await browse()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Could not open the folder picker. Try again.'
    )
    await browse()
    expect(container.querySelector('input')?.value).toBe('/candidate')
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })

  it.each(['reject', 'business'] as const)(
    'releases adoption busy state on %s failure and retries',
    async (failure) => {
      vi.mocked(window.api.storage.pickDirectory).mockResolvedValue('/candidate')
      vi.mocked(window.api.storage.inspectDataRoot).mockResolvedValue({
        kind: 'adopt',
        dataRoot: '/candidate/OpenScience'
      })
      if (failure === 'reject')
        vi.mocked(window.api.storage.setDataRootAndRelaunch).mockRejectedValueOnce(
          new Error('IPC unavailable')
        )
      else
        vi.mocked(window.api.storage.setDataRootAndRelaunch).mockResolvedValueOnce({
          ok: false,
          error: 'Could not switch to this folder.'
        })
      await renderEditor()
      await browse()
      await confirmAdopt()
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        'Could not switch to this folder.'
      )
      expect(container.querySelector('input')?.value).toBe('/candidate')
      expect(container.textContent).not.toContain('Switching…')
      await confirmAdopt()
      expect(window.api.storage.setDataRootAndRelaunch).toHaveBeenCalledTimes(2)
      expect(container.textContent).toContain('Switching…')
      expect(container.querySelector('input')?.matches(':disabled')).toBe(true)
    }
  )

  it('reports default inspection rejection and allows retry', async () => {
    vi.mocked(window.api.storage.inspectDataRoot).mockRejectedValueOnce(
      new Error('IPC unavailable')
    )
    await renderEditor()
    const useDefault = async (): Promise<void> => {
      await act(async () =>
        clickButton((b) => b.textContent?.includes('move it back to the default location') ?? false)
      )
    }
    await useDefault()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'The default location is not usable.'
    )
    await useDefault()
    expect(window.api.storage.detectActive).toHaveBeenCalledOnce()
  })

  it.each(['resolve', 'reject'] as const)(
    'ignores a stale inspection %s after a newer path',
    async (outcome) => {
      let resolve!: (value: { kind: 'adopt'; dataRoot: string }) => void
      let reject!: (error: Error) => void
      vi.mocked(window.api.storage.pickDirectory)
        .mockResolvedValueOnce('/a')
        .mockResolvedValueOnce('/b')
      vi.mocked(window.api.storage.inspectDataRoot).mockImplementationOnce(
        () =>
          new Promise((yes, no) => {
            resolve = yes
            reject = no
          })
      )
      await renderEditor()
      await browse()
      await browse()
      await act(async () => {
        if (outcome === 'resolve') resolve({ kind: 'adopt', dataRoot: '/a/OpenScience' })
        else reject(new Error('late failure'))
      })
      expect(container.querySelector('input')?.value).toBe('/b')
      expect(container.textContent).not.toContain('Use this folder')
      expect(container.querySelector('[role="alert"]')).toBeNull()
    }
  )

  it.each(['picker', 'default', 'inspection'] as const)(
    'invalidates pending %s work on cancel',
    async (operation) => {
      let finish!: () => void
      await renderEditor()
      if (operation === 'picker') {
        vi.mocked(window.api.storage.pickDirectory).mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = () => resolve('/late')
            })
        )
        await browse()
      } else {
        vi.mocked(window.api.storage.inspectDataRoot).mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = () => resolve({ kind: 'adopt', dataRoot: '/late/OpenScience' })
            })
        )
        if (operation === 'default')
          await act(async () =>
            clickButton(
              (b) => b.textContent?.includes('move it back to the default location') ?? false
            )
          )
        else {
          vi.mocked(window.api.storage.pickDirectory).mockResolvedValueOnce('/late')
          await browse()
        }
      }
      await act(async () => clickButton((b) => b.textContent?.trim() === 'Cancel'))
      await act(async () => finish())
      expect(container.querySelector('input')).toBeNull()
      expect(document.body.querySelector('[role="alertdialog"]')).toBeNull()
      await openEditor()
      expect(container.querySelector('input')?.value).toBe('')
      expect(container.textContent).not.toContain('Use this folder')
    }
  )

  it('invalidates an old classification as soon as typing starts', async () => {
    vi.mocked(window.api.storage.pickDirectory).mockResolvedValue('/candidate')
    await renderEditor()
    await browse()
    vi.mocked(window.api.storage.inspectDataRoot).mockImplementation(() => new Promise(() => {}))
    await act(async () =>
      fireEvent.change(container.querySelector('input')!, { target: { value: '/other' } })
    )
    expect(
      Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent === 'Change location'
      )?.disabled
    ).toBe(true)
  })

  it('explains retained workspaces, pending cleanup and the limits of usage sizes', async () => {
    useStorageInfoStore.setState({
      status: richInfo,
      info: {
        ...richInfo,
        cleanupPending: true,
        usage: {
          totalBytes: 17,
          categories: [
            {
              key: 'workspaces',
              bytes: 17,
              children: [{ name: 'retained', bytes: 17, retainedAfterDelete: true }]
            }
          ]
        }
      },
      scannedAt: Date.now()
    })
    await act(async () => root.render(<StoragePanel />))
    clickButton((b) => b.textContent?.includes('Session workspaces') ?? false)
    expect(container.textContent).toContain('Retained after deletion')
    expect(container.textContent).toContain('Cleanup from an earlier move is still pending.')
    expect(container.textContent).toContain('Sizes are not estimates of space freed by deletion.')
    expect(container.querySelector('button[aria-label="Open folder"]')).not.toBeNull()
  })

  it('opens an individual retained Session workspace from its usage row', async () => {
    useStorageInfoStore.setState({
      status: richInfo,
      info: richInfo,
      scannedAt: Date.now(),
      isLoading: false,
      isRefreshing: false,
      loadError: undefined
    })

    await act(async () => root.render(<StoragePanel />))
    clickButton((button) => button.textContent?.includes('Session workspaces') ?? false)

    const workspaceRow = Array.from(container.querySelectorAll<HTMLElement>('div')).find(
      (element) => element.textContent?.includes('workspace-id')
    )
    const open = workspaceRow?.querySelector<HTMLButtonElement>('button[aria-label="Open folder"]')

    expect(open).toBeDefined()
    await act(async () => {
      open?.click()
      await Promise.resolve()
    })
    expect(window.api.localFs.openPath).toHaveBeenCalledWith(
      '/home/u/.open-science/workspaces/workspace-id'
    )
  })

  it('does not offer the host folder action from a Web client', async () => {
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0')
    useStorageInfoStore.setState({
      status: richInfo,
      info: richInfo,
      scannedAt: Date.now(),
      isLoading: false,
      isRefreshing: false,
      loadError: undefined
    })

    await act(async () => root.render(<StoragePanel />))
    clickButton((button) => button.textContent?.includes('Session workspaces') ?? false)

    expect(container.querySelector('button[aria-label="Open folder"]')).toBeNull()
    expect(window.api.localFs.openPath).not.toHaveBeenCalled()
  })

  it('shows the data location while the usage scan is still running', async () => {
    let finishScan!: (info: StorageInfo) => void
    vi.mocked(window.api.storage.getInfo).mockImplementationOnce(
      () => new Promise<StorageInfo>((resolve) => (finishScan = resolve))
    )

    await act(async () => root.render(<StoragePanel />))

    expect(document.body.textContent).toContain('/home/u/.open-science')
    expect(document.body.textContent).toContain('Scanning…')

    await act(async () => {
      finishScan({
        dataRoot: '/home/u/.open-science',
        isDefault: true,
        defaultDataRoot: '/home/u/.open-science',
        defaultParent: '/home/u',
        dataRootMissing: false,
        legacyDataMovePrompt: false,
        cleanupPending: false,
        canAutoSelectDataDrive: false,
        usage: { categories: [], totalBytes: 35_600_000 },
        availableBytes: 500_000_000_000
      })
      await Promise.resolve()
    })

    expect(document.body.textContent).not.toContain('Scanning…')
    expect(document.body.textContent).toContain('35.6 MB on disk')
  })

  it('offers a retry when both lightweight status and the initial usage scan fail', async () => {
    vi.mocked(window.api.storage.getStatus).mockRejectedValueOnce(
      new Error('storage status unavailable')
    )
    vi.mocked(window.api.storage.getInfo)
      .mockRejectedValueOnce(new Error('storage scan unavailable'))
      .mockResolvedValueOnce({
        dataRoot: '/home/u/.open-science',
        isDefault: true,
        defaultDataRoot: '/home/u/.open-science',
        defaultParent: '/home/u',
        dataRootMissing: false,
        legacyDataMovePrompt: false,
        cleanupPending: false,
        canAutoSelectDataDrive: false,
        usage: { categories: [], totalBytes: 35_600_000 },
        availableBytes: 500_000_000_000
      })

    await act(async () => {
      root.render(<StoragePanel />)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(document.body.textContent).toContain('Could not scan storage usage. Try again.')
    const retry = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Retry'
    )
    expect(retry).not.toBeUndefined()

    await act(async () => {
      retry?.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(document.body.textContent).toContain('/home/u/.open-science')
    expect(document.body.textContent).not.toContain('Could not scan storage usage. Try again.')
  })

  it('keeps the previous usage visible and offers retry after a refresh fails', async () => {
    const cachedInfo: StorageInfo = {
      ...richInfo,
      defaultDataRoot: '/home/u/.open-science',
      defaultParent: '/home/u',
      dataRootMissing: false,
      legacyDataMovePrompt: false,
      cleanupPending: false
    }
    useStorageInfoStore.setState({
      status: cachedInfo,
      info: cachedInfo,
      scannedAt: Date.now(),
      isLoading: false,
      isRefreshing: false,
      loadError: undefined
    })
    vi.mocked(window.api.storage.getInfo).mockRejectedValueOnce(new Error('scan failed'))

    await act(async () => root.render(<StoragePanel />))
    await act(async () => {
      clickButton((button) => button.textContent?.trim() === 'Refresh')
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(container.textContent).toMatch(/3\.7 GB/)
    expect(document.body.textContent).toContain('Could not scan storage usage. Try again.')
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent?.trim() === 'Retry'
      )
    ).toBe(true)

    await act(async () => {
      clickButton((button) => button.textContent?.trim() === 'Retry')
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(document.body.textContent).not.toContain('Could not scan storage usage. Try again.')
  })

  it('uses shared settings dialog chrome for data-location confirmations', async () => {
    ;(
      window as unknown as { api: { storage: { pickDirectory: ReturnType<typeof vi.fn> } } }
    ).api.storage.pickDirectory.mockResolvedValue('/mnt/existing')
    ;(
      window as unknown as { api: { storage: { inspectDataRoot: ReturnType<typeof vi.fn> } } }
    ).api.storage.inspectDataRoot.mockResolvedValue({
      kind: 'adopt',
      dataRoot: '/mnt/existing/OpenScience'
    })

    await act(async () => {
      root.render(<StoragePanel />)
    })
    await act(async () => {
      await Promise.resolve()
    })

    await act(async () => {
      clickButton((button) => button.textContent?.trim() === 'Change location')
      await Promise.resolve()
    })

    const warningOverlay = Array.from(document.body.querySelectorAll<HTMLElement>('div')).find(
      (element) => element.className.includes('bg-black/50')
    )
    const warningDialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')

    expect(warningOverlay?.className).toContain('data-[state=open]:fade-in-0')
    expect(warningOverlay?.className).not.toContain('backdrop-blur')
    expect(warningDialog?.className).toContain('rounded-xl')
    expect(warningDialog?.className).toContain('border-border')
    expect(warningDialog?.className).toContain('bg-card')
    expect(warningDialog?.className).toContain('shadow-dialog')
    expect(warningDialog?.className).toContain('data-[state=open]:zoom-in-95')
    expect(warningDialog?.className).toContain('p-0')
    expect(
      Array.from(warningDialog?.querySelectorAll<HTMLElement>('div') ?? []).some((element) =>
        element.className.includes('border-b border-border-300/90')
      )
    ).toBe(true)
    expect(
      Array.from(warningDialog?.querySelectorAll<HTMLElement>('div') ?? []).some((element) =>
        element.className.includes('border-t border-border-300/90')
      )
    ).toBe(true)

    await act(async () => {
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent?.trim() === 'Continue')
        ?.click()
      await Promise.resolve()
    })
    await act(async () => {
      clickButton((button) => button.textContent?.includes('Browse') ?? false)
      await Promise.resolve()
    })
    clickButton((button) => button.textContent?.trim() === 'Use this folder')

    const adoptDialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')
    expect(adoptDialog?.className).toContain('rounded-xl')
    expect(adoptDialog?.className).toContain('border-border')
    expect(adoptDialog?.className).toContain('bg-card')
    expect(adoptDialog?.className).toContain('data-[state=open]:zoom-in-95')
    expect(adoptDialog?.className).toContain('p-0')
    expect(
      Array.from(adoptDialog?.querySelectorAll<HTMLElement>('div') ?? []).some((element) =>
        element.className.includes('border-b border-border-300/90')
      )
    ).toBe(true)
    expect(
      Array.from(adoptDialog?.querySelectorAll<HTMLElement>('div') ?? []).some((element) =>
        element.className.includes('border-t border-border-300/90')
      )
    ).toBe(true)
  })

  it('shows the exact application-storage failure and reveals the trusted config root', async () => {
    const detail = '/home/u/.open-science — EACCES: permission denied'
    useSettingsStore.setState({
      environmentCheck: environment([
        {
          id: 'storage',
          label: 'App storage permission',
          status: 'failed',
          summary: 'Open-Science cannot write to its private data folder.',
          detail
        }
      ])
    })

    await act(async () => root.render(<StoragePanel />))

    expect(container.textContent).toContain('Application storage')
    expect(container.textContent).toContain(detail)
    const reveal = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.includes('Reveal')
    )
    await act(async () => reveal?.click())

    expect(window.api.storage.revealAppStorage).toHaveBeenCalledWith()
  })

  it('uses warning styling only while application storage remains unavailable', async () => {
    const repairedEnvironment = environment([
      {
        id: 'storage',
        label: 'App storage permission',
        status: 'passed',
        summary: 'Open-Science can write to its private data folder.',
        detail: '/home/u/.open-science'
      }
    ])
    const checkEnvironment = vi.fn().mockImplementation(async () => {
      useSettingsStore.setState({ environmentCheck: repairedEnvironment })
      return repairedEnvironment
    })
    useSettingsStore.setState({
      environmentCheck: environment([
        {
          id: 'storage',
          label: 'App storage permission',
          status: 'failed',
          summary: 'Open-Science cannot write to its private data folder.',
          detail: '/home/u/.open-science — EACCES: permission denied'
        }
      ]),
      checkEnvironment
    } as never)

    await act(async () => root.render(<StoragePanel />))

    const repairNotice = container.querySelector<HTMLElement>(
      '[aria-label="Application storage"] .space-y-3'
    )
    expect(repairNotice?.className).toContain('border-status-warning-foreground/30')
    expect(repairNotice?.className).toContain('bg-status-warning-surface/5')
    expect(repairNotice?.querySelector('.lucide-triangle-alert')).not.toBeNull()

    const recheck = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Check again'
    )
    await act(async () => recheck?.click())

    const repairedNotice = container.querySelector<HTMLElement>(
      '[aria-label="Application storage"] .space-y-3'
    )
    expect(repairedNotice?.className).not.toContain('border-status-warning-foreground/30')
    expect(repairedNotice?.className).not.toContain('bg-status-warning-surface/5')
    expect(repairedNotice?.querySelector('.lucide-triangle-alert')).toBeNull()
    expect(repairedNotice?.querySelector('.text-emerald-600')).not.toBeNull()
  })

  it('waits for an explicit Continue action after storage passes but Agent still fails', async () => {
    const repairedEnvironment = environment([
      {
        id: 'storage',
        label: 'App storage permission',
        status: 'passed',
        summary: 'Open-Science can write to its private data folder.',
        detail: '/home/u/.open-science'
      },
      {
        id: 'agent',
        label: 'Claude runtime',
        status: 'failed',
        summary: 'Claude is missing.'
      }
    ])
    const checkEnvironment = vi.fn().mockImplementation(async () => {
      useSettingsStore.setState({ environmentCheck: repairedEnvironment })
      return repairedEnvironment
    })
    const onContinueToAgent = vi.fn()
    useSettingsStore.setState({
      environmentCheck: environment([
        {
          id: 'storage',
          label: 'App storage permission',
          status: 'failed',
          summary: 'Open-Science cannot write to its private data folder.',
          detail: '/home/u/.open-science — EACCES: permission denied'
        }
      ]),
      checkEnvironment
    } as never)

    await act(async () => root.render(<StoragePanel onContinueToAgent={onContinueToAgent} />))
    const recheck = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Check again'
    )
    await act(async () => recheck?.click())

    expect(onContinueToAgent).not.toHaveBeenCalled()
    const continueButton = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Continue to repair Agent'
    )
    expect(continueButton).toBeDefined()

    await act(async () => continueButton?.click())
    expect(onContinueToAgent).toHaveBeenCalledOnce()
  })

  it('keeps a full-check failure visible after Check again', async () => {
    const checkEnvironment = vi.fn().mockImplementation(async () => {
      useSettingsStore.setState({ environmentCheckError: 'Environment probe failed.' })
      return undefined
    })
    useSettingsStore.setState({
      environmentCheck: environment([
        {
          id: 'storage',
          label: 'App storage permission',
          status: 'failed',
          summary: 'Open-Science cannot write to its private data folder.',
          detail: '/home/u/.open-science — EACCES: permission denied'
        }
      ]),
      checkEnvironment
    })

    await act(async () => root.render(<StoragePanel />))
    const recheck = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Check again'
    )
    await act(async () => recheck?.click())

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Environment probe failed.'
    )
  })

  it('follows later authoritative environment updates after a storage recheck', async () => {
    const repairedWithAgentFailure = environment([
      {
        id: 'storage',
        label: 'App storage permission',
        status: 'passed',
        summary: 'Open-Science can write to its private data folder.'
      },
      {
        id: 'agent',
        label: 'Claude runtime',
        status: 'failed',
        summary: 'Claude is missing.'
      }
    ])
    const checkEnvironment = vi.fn().mockImplementation(async () => {
      useSettingsStore.setState({ environmentCheck: repairedWithAgentFailure })
      return repairedWithAgentFailure
    })
    useSettingsStore.setState({
      environmentCheck: environment([
        {
          id: 'storage',
          label: 'App storage permission',
          status: 'failed',
          summary: 'Open-Science cannot write to its private data folder.'
        }
      ]),
      checkEnvironment
    })

    await act(async () => root.render(<StoragePanel />))
    const recheck = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Check again'
    )
    await act(async () => recheck?.click())
    expect(container.textContent).toContain('Continue to repair Agent')

    await act(async () => {
      useSettingsStore.setState({
        environmentCheck: environment([
          {
            id: 'storage',
            label: 'App storage permission',
            status: 'passed',
            summary: 'Open-Science can write to its private data folder.'
          }
        ])
      })
    })

    expect(container.textContent).not.toContain('Continue to repair Agent')
  })

  it('shows a rejected reveal call inline', async () => {
    useSettingsStore.setState({
      environmentCheck: environment([
        {
          id: 'storage',
          label: 'App storage permission',
          status: 'failed',
          summary: 'Open-Science cannot write to its private data folder.'
        }
      ])
    })
    window.api.storage.revealAppStorage = vi
      .fn()
      .mockRejectedValue(new Error('The folder could not be opened.'))

    await act(async () => root.render(<StoragePanel />))
    const reveal = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.includes('Reveal')
    )
    await act(async () => reveal?.click())

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'The folder could not be opened.'
    )
  })

  it('disables Check again and shows progress while the full check is running', async () => {
    let finishCheck: (() => void) | undefined
    const checkEnvironment = vi.fn(
      () =>
        new Promise<undefined>((resolve) => {
          finishCheck = () => resolve(undefined)
        })
    )
    useSettingsStore.setState({
      environmentCheck: environment([
        {
          id: 'storage',
          label: 'App storage permission',
          status: 'failed',
          summary: 'Open-Science cannot write to its private data folder.'
        }
      ]),
      checkEnvironment
    })

    await act(async () => root.render(<StoragePanel />))
    const recheck = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Check again'
    )
    act(() => recheck?.click())

    const checking = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Checking…'
    )
    expect(checking?.disabled).toBe(true)

    await act(async () => finishCheck?.())
  })

  it('shows a loading state before the data location resolves', () => {
    act(() => {
      root.render(<StoragePanel />)
    })

    expect(container.textContent).toContain('Loading')
  })

  it('shows the hand-editing warning only after Change location is clicked', async () => {
    await act(async () => {
      root.render(<StoragePanel />)
    })
    await act(async () => {
      await Promise.resolve()
    })

    // The warning is gated behind the confirm step — not shown on the collapsed panel.
    expect(container.textContent).not.toContain('Open-Science manages this folder')

    await act(async () => {
      clickButton((button) => button.textContent?.trim() === 'Change location')
      await Promise.resolve()
    })

    expect(document.body.textContent).toContain('Open-Science manages this folder')
    expect(document.body.textContent).toContain(
      "Don't move, rename, or delete files inside it — doing so can break your projects and history."
    )
  })

  it('loads and displays the current data location', async () => {
    await act(async () => {
      root.render(<StoragePanel />)
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(container.textContent).toContain('/home/u/.open-science')
    expect(container.textContent).toMatch(/35\.6 MB/)
    expect(container.textContent).toContain('default location')
    expect(
      Array.from(container.querySelectorAll('button')).some((button) =>
        button.textContent?.includes('Change location')
      )
    ).toBe(true)
  })

  it('renders the disk-usage breakdown with expandable runtime children', async () => {
    ;(
      window as unknown as { api: { storage: { getInfo: ReturnType<typeof vi.fn> } } }
    ).api.storage.getInfo.mockResolvedValue(richInfo)

    await act(async () => {
      root.render(<StoragePanel />)
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(container.textContent).toContain('Artifacts')
    expect(container.textContent).toMatch(/22\.7 MB/)
    expect(container.textContent).toContain('Compute cache')
    expect(container.textContent).toContain('Runtime')
    expect(container.textContent).toMatch(/3\.7 GB/)
    expect(container.textContent).toContain('Execution evidence')
    expect(container.textContent).toMatch(/8\.3 MB/)
    expect(container.textContent).toContain('Total')
    expect(container.textContent).toContain('Available on disk')
    expect(container.textContent).toMatch(/530\.6 GB/)
    expect(container.querySelector('.bg-storage-artifacts')).not.toBeNull()
    expect(container.querySelector('.bg-storage-compute')).not.toBeNull()
    expect(container.querySelector('.bg-storage-runtime')).not.toBeNull()
    expect(container.querySelector('.bg-storage-execution-evidence')).not.toBeNull()
    expect(container.querySelector('.bg-sky-500')).toBeNull()
    expect(container.querySelector('.bg-violet-500')).toBeNull()

    // Children are collapsed until the runtime row is expanded.
    expect(container.textContent).not.toContain('python')

    clickButton((button) => button.textContent?.includes('Runtime') ?? false)

    expect(container.textContent).toContain('python')
    expect(container.textContent).toMatch(/58\.4 MB/)
    expect(container.textContent).toContain('r')
    expect(container.textContent).toMatch(/25\.5 MB/)
  })

  it('labels the Artifacts quarantine child and fits shared hard links in the usage bar', async () => {
    ;(
      window as unknown as { api: { storage: { getInfo: ReturnType<typeof vi.fn> } } }
    ).api.storage.getInfo.mockResolvedValue({
      ...richInfo,
      usage: {
        categories: [
          {
            key: 'artifacts',
            bytes: 3_000_000,
            children: [
              { name: 'saved', bytes: 2_000_000 },
              { name: 'recovery-quarantine', bytes: 1_000_000 }
            ]
          },
          { key: 'uploads', bytes: 1_000_000 },
          // Hard links of the artifact and upload bytes: counted in its row, once in the total.
          { key: 'execution-file-evidence', bytes: 4_000_000 }
        ],
        totalBytes: 4_000_000
      }
    })

    await act(async () => {
      root.render(<StoragePanel />)
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(container.textContent).toContain(
      'Hard-linked files count once in each category and once in the total'
    )
    const widths = Array.from(
      container.querySelectorAll<HTMLElement>('.flex.h-2 > div[style]')
    ).map((segment) => Number.parseFloat(segment.style.width))
    expect(widths).toEqual([37.5, 12.5, 50])

    expect(container.textContent).not.toContain('Recovery quarantine')
    clickButton((button) => button.textContent?.includes('Artifacts') ?? false)
    expect(container.textContent).toContain('Saved artifacts')
    expect(container.textContent).toContain('Recovery quarantine')
    expect(container.textContent).not.toContain('recovery-quarantine')
  })

  it('renders an empty disk-usage state without dividing by zero when totalBytes is 0', async () => {
    ;(
      window as unknown as { api: { storage: { getInfo: ReturnType<typeof vi.fn> } } }
    ).api.storage.getInfo.mockResolvedValue({
      dataRoot: '/home/u/.open-science',
      isDefault: true,
      usage: { categories: [], totalBytes: 0 },
      availableBytes: 500_000_000_000
    })

    await act(async () => {
      root.render(<StoragePanel />)
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(container.textContent).toContain('No data yet')
    expect(container.textContent).not.toContain('NaN')
    expect(container.textContent).not.toContain('Infinity')
  })

  it.each([
    [undefined, '31.0 MB'],
    [0, '0 B']
  ] as const)('shows the move estimate for migratableBytes=%s', async (migratableBytes, size) => {
    vi.mocked(window.api.storage.getInfo).mockResolvedValue({
      ...richInfo,
      usage: { ...richInfo.usage, migratableBytes }
    })
    vi.mocked(window.api.storage.pickDirectory).mockResolvedValue('/mnt/data')
    await act(async () => root.render(<StoragePanel />))
    await openEditor()
    await act(async () => clickButton((button) => button.textContent?.includes('Browse') ?? false))
    expect(container.textContent).toContain(`Your existing data (~${size}) will be moved`)
  })

  it('collects the target path via Browse and opens the migration flow on Change', async () => {
    ;(
      window as unknown as {
        api: {
          storage: { getInfo: ReturnType<typeof vi.fn>; pickDirectory: ReturnType<typeof vi.fn> }
        }
      }
    ).api.storage.getInfo.mockResolvedValue(richInfo)
    ;(
      window as unknown as { api: { storage: { pickDirectory: ReturnType<typeof vi.fn> } } }
    ).api.storage.pickDirectory.mockResolvedValue('/mnt/data')
    ;(
      window as unknown as { api: { storage: { inspectDataRoot: ReturnType<typeof vi.fn> } } }
    ).api.storage.inspectDataRoot.mockResolvedValue({
      kind: 'move',
      dataRoot: '/mnt/data/OpenScience',
      targetAvailableBytes: 100_000_000
    })

    await act(async () => {
      root.render(<StoragePanel />)
    })
    await act(async () => {
      await Promise.resolve()
    })

    await openEditor()

    // Editor open, nothing picked yet: the move action is disabled until a valid target is chosen.
    const changeButtonBefore = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button')
    ).find((button) => button.textContent?.trim() === 'Change location')
    expect(changeButtonBefore?.disabled).toBe(true)

    await act(async () => {
      clickButton((button) => button.textContent?.includes('Browse') ?? false)
      await Promise.resolve()
    })

    const input = container.querySelector('input[type="text"]') as HTMLInputElement
    expect(input.value).toBe('/mnt/data')
    // The final `<parent>/OpenScience` path is shown so the user sees the appended folder before
    // acting, not just the raw parent they picked.
    expect(container.textContent).toContain('Data will be stored in')
    expect(container.textContent).toContain('/mnt/data/OpenScience')
    expect(container.textContent).toContain('Available on target disk: 100.0 MB')
    // The estimate is main's unique-identity move size, not the sum of rows that share hard links.
    expect(container.textContent).toContain('Your existing data (~22.7 MB) will be moved')
    expect(container.textContent).not.toContain('Your existing data (~31.0 MB)')
    expect(container.textContent).not.toContain('Your existing data (~3.7 GB)')
    expect(container.textContent).toContain(
      'Python/R environments are rebuilt at the new location after restart (not copied).'
    )
    expect(container.textContent).toContain(
      'Rebuilding environments may require additional disk space that cannot be estimated reliably in advance.'
    )
    expect(container.textContent).toContain(
      'Packages installed only with pip or from CRAN are not guaranteed to be restored by this relocation.'
    )

    const changeButtonAfter = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button')
    ).find((button) => button.textContent?.trim() === 'Change location')
    expect(changeButtonAfter?.disabled).toBe(false)

    await act(async () => {
      clickButton((button) => button.textContent?.trim() === 'Change location')
      await Promise.resolve()
    })

    // Change opens the migration flow, which detects running sessions before moving anything.
    expect(
      (window as unknown as { api: { storage: { detectActive: ReturnType<typeof vi.fn> } } }).api
        .storage.detectActive
    ).toHaveBeenCalled()
  })

  it('collapses the editor and clears the field on Cancel', async () => {
    ;(
      window as unknown as { api: { storage: { pickDirectory: ReturnType<typeof vi.fn> } } }
    ).api.storage.pickDirectory.mockResolvedValue('/mnt/data')

    await act(async () => {
      root.render(<StoragePanel />)
    })
    await act(async () => {
      await Promise.resolve()
    })

    await openEditor()
    await act(async () => {
      clickButton((button) => button.textContent?.includes('Browse') ?? false)
      await Promise.resolve()
    })

    expect((container.querySelector('input[type="text"]') as HTMLInputElement).value).toBe(
      '/mnt/data'
    )

    clickButton((button) => button.textContent?.trim() === 'Cancel')

    // Cancel collapses the editor entirely (input gone) and restores the header button.
    expect(container.querySelector('input[type="text"]')).toBeNull()
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent?.trim() === 'Change location'
      )
    ).toBe(true)

    // Reopening starts from an empty field.
    await openEditor()
    expect((container.querySelector('input[type="text"]') as HTMLInputElement).value).toBe('')
  })

  it('a path classified as move shows the migrate action, not the adopt one', async () => {
    ;(
      window as unknown as { api: { storage: { pickDirectory: ReturnType<typeof vi.fn> } } }
    ).api.storage.pickDirectory.mockResolvedValue('/mnt/empty')
    ;(
      window as unknown as { api: { storage: { inspectDataRoot: ReturnType<typeof vi.fn> } } }
    ).api.storage.inspectDataRoot.mockResolvedValue({
      kind: 'move',
      dataRoot: '/mnt/empty/OpenScience'
    })

    await act(async () => {
      root.render(<StoragePanel />)
    })
    await act(async () => {
      await Promise.resolve()
    })
    await openEditor()
    await act(async () => {
      clickButton((button) => button.textContent?.includes('Browse') ?? false)
      await Promise.resolve()
    })

    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent?.trim() === 'Change location'
      )
    ).toBe(true)
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent?.trim() === 'Use this folder'
      )
    ).toBe(false)
  })

  it('a path classified as adopt shows "Use this folder" and switches without moving', async () => {
    ;(
      window as unknown as { api: { storage: { pickDirectory: ReturnType<typeof vi.fn> } } }
    ).api.storage.pickDirectory.mockResolvedValue('/mnt/existing')
    ;(
      window as unknown as { api: { storage: { inspectDataRoot: ReturnType<typeof vi.fn> } } }
    ).api.storage.inspectDataRoot.mockResolvedValue({
      kind: 'adopt',
      dataRoot: '/mnt/existing/OpenScience'
    })

    await act(async () => {
      root.render(<StoragePanel />)
    })
    await act(async () => {
      await Promise.resolve()
    })
    await openEditor()
    await act(async () => {
      clickButton((button) => button.textContent?.includes('Browse') ?? false)
      await Promise.resolve()
    })

    expect(container.textContent).toContain('already contains Open-Science data')
    expect(container.textContent).toContain('Data will be stored in')
    expect(container.textContent).toContain('/mnt/existing/OpenScience')
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent?.trim() === 'Change location'
      )
    ).toBe(false)

    clickButton((button) => button.textContent?.trim() === 'Use this folder')
    const dialog = document.body.querySelector('[role="alertdialog"]')
    expect(dialog).not.toBeNull()
    // The confirm dialog shows the derived `<parent>/OpenScience` target, not the raw parent.
    expect(dialog?.textContent).toContain('/mnt/existing/OpenScience')

    // Search only within the dialog: the "Use this folder" trigger button (still in `container`,
    // which lives inside document.body) has identical text to the dialog's confirm action.
    const confirmButton = Array.from(dialog?.querySelectorAll('button') ?? []).find((button) =>
      /^use this folder$/i.test(button.textContent ?? '')
    )
    await act(async () => {
      confirmButton?.click()
    })

    expect(
      (
        window as unknown as {
          api: { storage: { setDataRootAndRelaunch: ReturnType<typeof vi.fn> } }
        }
      ).api.storage.setDataRootAndRelaunch
    ).toHaveBeenCalledWith('/mnt/existing/OpenScience', false, undefined)
    // Adopt never touches the migration engine.
    expect(
      (window as unknown as { api: { storage: { migrate: ReturnType<typeof vi.fn> } } }).api.storage
        .migrate
    ).not.toHaveBeenCalled()
  })

  it('a path classified as invalid shows the inline error and disables both actions', async () => {
    ;(
      window as unknown as { api: { storage: { pickDirectory: ReturnType<typeof vi.fn> } } }
    ).api.storage.pickDirectory.mockResolvedValue('/mnt/bad')
    ;(
      window as unknown as { api: { storage: { inspectDataRoot: ReturnType<typeof vi.fn> } } }
    ).api.storage.inspectDataRoot.mockResolvedValue({
      kind: 'invalid',
      dataRoot: '/mnt/bad/OpenScience',
      error: 'The selected folder is not writable.'
    })

    await act(async () => {
      root.render(<StoragePanel />)
    })
    await act(async () => {
      await Promise.resolve()
    })
    await openEditor()
    await act(async () => {
      clickButton((button) => button.textContent?.includes('Browse') ?? false)
      await Promise.resolve()
    })

    expect(container.textContent).toContain('The selected folder is not writable.')
    const changeButton = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Change location'
    )
    expect(changeButton?.disabled).toBe(true)
    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent?.trim() === 'Use this folder'
      )
    ).toBe(false)
  })

  it('a recoverable verified copy opens recovery and refreshes the target after discard', async () => {
    ;(
      window as unknown as { api: { storage: { pickDirectory: ReturnType<typeof vi.fn> } } }
    ).api.storage.pickDirectory.mockResolvedValue('/mnt/interrupted')
    ;(
      window as unknown as { api: { storage: { inspectDataRoot: ReturnType<typeof vi.fn> } } }
    ).api.storage.inspectDataRoot
      .mockResolvedValueOnce({
        kind: 'recover',
        recoveryStatus: 'verified',
        dataRoot: '/mnt/interrupted/OpenScience'
      })
      .mockResolvedValue({
        kind: 'move',
        dataRoot: '/mnt/interrupted/OpenScience'
      })

    await act(async () => {
      root.render(<StoragePanel />)
      await Promise.resolve()
    })
    await openEditor()
    await act(async () => {
      clickButton((button) => button.textContent?.includes('Browse') ?? false)
      await Promise.resolve()
    })

    expect(container.textContent).toContain('verified copy from an interrupted move')
    expect(container.textContent).toContain('/mnt/interrupted/OpenScience')

    await act(async () => {
      clickButton((button) => button.textContent?.trim() === 'Resolve unfinished move')
      await Promise.resolve()
    })

    expect(document.body.textContent).toContain('Verified data copy found')
    expect(
      (window as unknown as { api: { storage: { migrate: ReturnType<typeof vi.fn> } } }).api.storage
        .migrate
    ).not.toHaveBeenCalled()

    await act(async () => {
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent?.trim() === 'Discard copy')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(document.body.textContent).not.toContain('Verified data copy found')
    expect(container.textContent).not.toContain('verified copy from an interrupted move')
    expect(container.textContent).toContain('Your existing data')
    expect(
      (
        window as unknown as {
          api: { storage: { inspectDataRoot: ReturnType<typeof vi.fn> } }
        }
      ).api.storage.inspectDataRoot
    ).toHaveBeenCalledTimes(2)
  })

  it('offers return-to-default inside the editor only when the current root is custom', async () => {
    ;(
      window as unknown as { api: { storage: { getInfo: ReturnType<typeof vi.fn> } } }
    ).api.storage.getInfo.mockResolvedValue({
      dataRoot: '/mnt/data/OpenScience',
      isDefault: false,
      defaultDataRoot: '/home/u/OpenScience',
      defaultParent: '/home/u',
      usage: { categories: [], totalBytes: 12_000_000 },
      availableBytes: 500_000_000_000
    })

    await act(async () => {
      root.render(<StoragePanel />)
    })
    await act(async () => {
      await Promise.resolve()
    })

    // Collapsed panel never shows it — it belongs to the relocation editor, behind Change location.
    expect(container.textContent).not.toContain('move it back to the default location')

    await openEditor()
    expect(
      Array.from(container.querySelectorAll('button')).some((button) =>
        button.textContent?.includes('move it back to the default location')
      )
    ).toBe(true)
    // The destination (default data root) is shown so the user sees where "back to default" goes.
    expect(container.textContent).toContain('/home/u/OpenScience')
  })

  it('does not offer return-to-default when the current root is already the default', async () => {
    // beforeEach's getInfo mock is isDefault:true.
    await act(async () => {
      root.render(<StoragePanel />)
    })
    await act(async () => {
      await Promise.resolve()
    })

    await openEditor()
    expect(container.textContent).not.toContain('move it back to the default location')
  })

  it('return-to-default inspects the exact default destination and opens the move-back flow', async () => {
    ;(
      window as unknown as { api: { storage: { getInfo: ReturnType<typeof vi.fn> } } }
    ).api.storage.getInfo.mockResolvedValue({
      dataRoot: '/mnt/data/OpenScience',
      isDefault: false,
      defaultDataRoot: '/home/u/Open-Science',
      defaultParent: '/home/u',
      usage: { categories: [], totalBytes: 12_000_000 },
      availableBytes: 500_000_000_000
    })
    // The default folder is empty (move), so the flow relocates the data back into it.
    ;(
      window as unknown as { api: { storage: { inspectDataRoot: ReturnType<typeof vi.fn> } } }
    ).api.storage.inspectDataRoot.mockResolvedValue({
      kind: 'move',
      dataRoot: '/home/u/Open-Science'
    })

    await act(async () => {
      root.render(<StoragePanel />)
    })
    await act(async () => {
      await Promise.resolve()
    })

    await openEditor()
    await act(async () => {
      clickButton(
        (button) => button.textContent?.includes('move it back to the default location') ?? false
      )
      await Promise.resolve()
    })

    // The displayed destination is the exact input to inspection and execution.
    expect(
      (window as unknown as { api: { storage: { inspectDataRoot: ReturnType<typeof vi.fn> } } }).api
        .storage.inspectDataRoot
    ).toHaveBeenCalledWith('/home/u/Open-Science')
    expect(window.api.storage.migrate).toHaveBeenCalledWith('/home/u/Open-Science', undefined)
    await act(async () => {
      Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent?.trim() === 'Restart now')!
        .click()
    })
    expect(window.api.storage.commitAndRelaunch).toHaveBeenCalledWith('/home/u/Open-Science')

    // A 'move' opens the migration modal, which detects running sessions before moving anything.
    expect(
      (window as unknown as { api: { storage: { detectActive: ReturnType<typeof vi.fn> } } }).api
        .storage.detectActive
    ).toHaveBeenCalled()
  })
  it.each(['adopt', 'recover'] as const)(
    'uses the displayed default for the %s confirmation',
    async (kind) => {
      const target = '/home/u/Open-Science-DEV'
      vi.mocked(window.api.storage.getInfo).mockResolvedValue({
        ...richInfo,
        dataRoot: '/home/u/OpenScience-DEV',
        isDefault: false,
        defaultDataRoot: target
      })
      vi.mocked(window.api.storage.inspectDataRoot).mockResolvedValue(
        kind === 'adopt'
          ? { kind, dataRoot: target }
          : { kind, dataRoot: target, recoveryStatus: 'verified' }
      )
      await act(async () => root.render(<StoragePanel />))
      await openEditor()
      await act(async () =>
        clickButton(
          (button) => button.textContent?.includes('move it back to the default location') ?? false
        )
      )
      expect(window.api.storage.inspectDataRoot).toHaveBeenCalledWith(target)
      if (kind === 'adopt') {
        expect(document.body.textContent).toContain(target)
        await act(async () => {
          Array.from(
            document.body
              .querySelector('[role="alertdialog"]')!
              .querySelectorAll<HTMLButtonElement>('button')
          )
            .find((button) => button.textContent?.trim() === 'Use this folder')!
            .click()
        })
        expect(window.api.storage.setDataRootAndRelaunch).toHaveBeenCalledWith(
          target,
          false,
          undefined
        )
        expect(window.api.storage.migrate).not.toHaveBeenCalled()
      } else {
        await act(async () => {
          Array.from(document.body.querySelectorAll<HTMLButtonElement>('button'))
            .find((button) => button.textContent?.trim() === 'Finish move')!
            .click()
        })
        expect(window.api.storage.commitAndRelaunch).toHaveBeenCalledWith(target)
      }
    }
  )
})

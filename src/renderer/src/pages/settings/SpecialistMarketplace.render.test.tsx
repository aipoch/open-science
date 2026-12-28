// @vitest-environment jsdom
import { act, StrictMode } from 'react'
import { fireEvent } from '@testing-library/react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SpecialistMarketplace, type SpecialistMarketplaceView } from './SpecialistMarketplace'
import { resetMarketplaceStoreForTests, useMarketplaceStore } from '../../stores/marketplace-store'
import {
  resetSpecialistMarketplaceInstallStoreForTests,
  useSpecialistMarketplaceInstallStore,
  useSpecialistStore
} from '../../stores/specialist-store'
import type { MarketplaceSnapshot } from '../../../../shared/specialist-marketplace'
import type { SpecialistListItem } from '../../../../shared/specialist'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

const openFilter = async (): Promise<void> => {
  await act(async () => {
    fireEvent.keyDown(container.querySelector('[aria-label="Filter Marketplace Specialists"]')!, {
      key: 'Enter'
    })
  })
}
const filterOption = (label: string): HTMLElement =>
  Array.from(document.body.querySelectorAll<HTMLElement>('[role="option"]')).find((option) =>
    option.textContent?.startsWith(label)
  )!
const selectFilter = async (label: string): Promise<void> => {
  await openFilter()
  await act(async () => {
    fireEvent.click(filterOption(label))
  })
}

const deferred = <Value,>(): {
  promise: Promise<Value>
  resolve: (value: Value) => void
  reject: (reason?: unknown) => void
} => {
  let resolve!: (value: Value) => void
  let reject!: (reason?: unknown) => void
  return {
    promise: new Promise<Value>((done, fail) => {
      resolve = done
      reject = fail
    }),
    resolve,
    reject
  }
}

const snapshot = {
  sources: [
    {
      id: 'github-example',
      kind: 'github' as const,
      name: 'Example Marketplace',
      repositoryUrl: 'https://github.com/example/marketplace',
      ref: 'main',
      trust: 'user-approved' as const,
      keyId: 'example-2026-01',
      keyFingerprint: 'a'.repeat(64),
      removable: true
    }
  ],
  specialists: [
    {
      sourceId: 'github-example',
      sourceName: 'Example Marketplace',
      sourceTrust: 'user-approved' as const,
      id: 'example-specialist',
      displayName: 'Example Specialist',
      summary: 'Focused research workflows.',
      author: 'Example Author',
      publisher: { id: 'example', name: 'Example Publisher' },
      version: '1.0.0'
    }
  ],
  failures: []
}

const release = {
  sourceId: 'github-example',
  specialistId: 'example-specialist',
  displayName: 'Example Specialist',
  summary: 'Focused research workflows.',
  author: 'Example Author',
  publisher: { id: 'example', name: 'Example Publisher' },
  version: '2.0.0',
  repository: 'https://github.com/example/upstream',
  commit: 'a'.repeat(40),
  license: 'MIT',
  compressedBytes: 100,
  uncompressedBytes: 200,
  fileCount: 2,
  defaultSkillIds: [],
  defaultConnectorIds: [],
  skills: [],
  connectors: []
}

beforeEach(() => {
  HTMLElement.prototype.scrollIntoView = vi.fn()
  // The Marketplace snapshot is module-level store state shared across renders; each case starts
  // from a pristine store so view-entry behavior (loading vs instant stale content) is hermetic.
  resetMarketplaceStoreForTests()
  resetSpecialistMarketplaceInstallStoreForTests()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  window.api = {
    specialist: {
      listMarketplace: vi.fn().mockResolvedValue(snapshot),
      inspectGitHubMarketplaceSource: vi.fn().mockResolvedValue({
        candidateToken: 'candidate',
        repositoryUrl: 'https://github.com/example/marketplace',
        ref: 'main',
        marketplaceId: 'example',
        name: 'Example Marketplace',
        keyId: 'example-2026-01',
        keyFingerprint: 'a'.repeat(64),
        specialistCount: 1
      }),
      addMarketplaceSource: vi.fn().mockResolvedValue(snapshot.sources[0]),
      cancelMarketplaceCandidate: vi.fn().mockResolvedValue(undefined),
      prepareMarketplaceInstall: vi.fn(),
      removeMarketplaceSource: vi.fn()
    }
  } as never
  useSpecialistStore.setState({ items: [] })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
  vi.restoreAllMocks()
  resetSpecialistMarketplaceInstallStoreForTests()
})

describe('Specialist Marketplace settings', () => {
  it('animates loading and shows a retryable error when every source is unavailable', async () => {
    const pending = deferred<MarketplaceSnapshot>()
    window.api.specialist.listMarketplace = vi.fn().mockReturnValueOnce(pending.promise)

    act(() => {
      root.render(<SpecialistMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    })

    const loading = container.querySelector('[role="status"]')
    expect(loading?.textContent).toContain('Loading Marketplace…')
    expect(loading?.querySelector('.animate-spin')).not.toBeNull()

    await act(async () => {
      pending.resolve({
        sources: snapshot.sources,
        specialists: [],
        failures: [
          {
            sourceId: 'github-example',
            sourceName: 'Example Marketplace',
            code: 'network',
            message: 'CDN and GitHub are unavailable.'
          }
        ]
      })
      await pending.promise
    })

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Marketplace could not be reached from any configured source.'
    )
    window.api.specialist.listMarketplace = vi.fn().mockResolvedValue(snapshot)
    await act(async () => {
      fireEvent.click(
        Array.from(container.querySelectorAll('button')).find((button) =>
          button.textContent?.includes('Retry')
        )!
      )
    })
    expect(container.textContent).toContain('Example Specialist')
  })

  it('loads remote listings without registering their Skills and opens one Specialist detail', async () => {
    const onNavigate = vi.fn()
    await act(async () => {
      root.render(<SpecialistMarketplace view={{ kind: 'marketplace' }} onNavigate={onNavigate} />)
    })

    expect(container.querySelector('h2')?.textContent).toBe('Specialists')
    expect(container.querySelector('[role="tablist"]')).not.toBeNull()
    expect(container.textContent).toContain('Example Specialist')
    expect(container.textContent).toContain('Example Publisher')
    expect(container.textContent).not.toContain('Author: Example Author')
    expect(document.querySelectorAll('input[type="checkbox"]')).toHaveLength(0)

    const listing = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Example Specialist')
    )
    fireEvent.click(listing!)
    expect(onNavigate).toHaveBeenCalledWith({
      kind: 'marketplace-release',
      sourceId: 'github-example',
      sourceName: 'Example Marketplace',
      sourceTrust: 'user-approved',
      id: 'example-specialist',
      version: '1.0.0',
      installedVersion: undefined,
      updateAvailable: undefined
    })
  })

  it('starts a card installation once with default and required capabilities', async () => {
    const onNavigate = vi.fn()
    const prepared =
      deferred<Awaited<ReturnType<typeof window.api.specialist.prepareMarketplaceInstall>>>()
    window.api.specialist.getMarketplaceRelease = vi.fn().mockResolvedValue({
      ...release,
      defaultSkillIds: ['analysis'],
      defaultConnectorIds: ['optional'],
      connectors: [
        { id: 'required', displayName: 'Required', required: true },
        { id: 'optional', displayName: 'Optional', required: false }
      ]
    })
    window.api.specialist.prepareMarketplaceInstall = vi.fn().mockReturnValue(prepared.promise)
    window.api.specialist.installMarketplace = vi.fn().mockResolvedValue({
      status: 'installed',
      specialist: { id: 'example-specialist' }
    })
    await act(async () =>
      root.render(<SpecialistMarketplace view={{ kind: 'marketplace' }} onNavigate={onNavigate} />)
    )
    const card = container.querySelector('li.resource-marketplace-card')!
    const button = [...card.querySelectorAll('button')].find(
      (item) => item.textContent === 'Install'
    )!
    expect(
      [...card.querySelectorAll('button')].some((item) => item.textContent === 'View details')
    ).toBe(true)
    await act(async () => fireEvent.click(button))
    const requestedView: SpecialistMarketplaceView = onNavigate.mock.calls[0][0]
    expect(requestedView).toMatchObject({ kind: 'marketplace-release', installRequested: true })
    await act(async () =>
      root.render(
        <StrictMode>
          <SpecialistMarketplace view={requestedView} onNavigate={onNavigate} />
        </StrictMode>
      )
    )
    expect(window.api.specialist.prepareMarketplaceInstall).toHaveBeenCalledExactlyOnceWith({
      sourceId: 'github-example',
      specialistId: 'example-specialist',
      version: '1.0.0',
      progressId: expect.any(String),
      selectedSkillIds: ['analysis'],
      selectedConnectorIds: ['optional', 'required']
    })
    expect(container.textContent).toContain('Installing…')
    await act(async () =>
      root.render(
        <StrictMode>
          <SpecialistMarketplace view={requestedView} onNavigate={onNavigate} />
        </StrictMode>
      )
    )
    expect(window.api.specialist.prepareMarketplaceInstall).toHaveBeenCalledTimes(1)
    window.api.specialist.listMarketplace = vi.fn().mockResolvedValue({
      ...snapshot,
      specialists: [{ ...snapshot.specialists[0], installedVersion: '1.0.0' }]
    })
    await act(async () =>
      prepared.resolve({
        release,
        package: { candidateToken: 'card-candidate', diagnostics: [], installable: true }
      } as Awaited<ReturnType<typeof window.api.specialist.prepareMarketplaceInstall>>)
    )
    expect(window.api.specialist.installMarketplace).toHaveBeenCalledExactlyOnceWith({
      candidateToken: 'card-candidate',
      skillConflictResolutions: []
    })
    expect(onNavigate).toHaveBeenLastCalledWith({ kind: 'list' })
    expect(useMarketplaceStore.getState().snapshot?.specialists[0].installedVersion).toBe('1.0.0')
  })

  it('keeps concurrent installs independent through background completion and delayed catalog refresh', async () => {
    const listingA = snapshot.specialists[0]
    const listingB = { ...listingA, id: 'second-specialist', displayName: 'Second Specialist' }
    const catalog = { ...snapshot, specialists: [listingA, listingB] }
    window.api.specialist.listMarketplace = vi.fn().mockResolvedValue(catalog)
    window.api.specialist.getMarketplaceRelease = vi.fn().mockImplementation(async (request) => ({
      ...release,
      specialistId: request.specialistId,
      version: request.version
    }))
    const first =
      deferred<Awaited<ReturnType<typeof window.api.specialist.prepareMarketplaceInstall>>>()
    const second =
      deferred<Awaited<ReturnType<typeof window.api.specialist.prepareMarketplaceInstall>>>()
    window.api.specialist.prepareMarketplaceInstall = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    window.api.specialist.installMarketplace = vi.fn().mockResolvedValue({
      status: 'installed',
      specialist: { id: listingA.id },
      provenanceLinked: true
    })
    window.api.specialist.onMarketplaceDownloadProgress = vi.fn(() => vi.fn())
    const onNavigate = vi.fn()
    const detail = (id: string): SpecialistMarketplaceView => ({
      kind: 'marketplace-release' as const,
      sourceId: listingA.sourceId,
      id,
      version: '1.0.0',
      installRequested: true
    })
    const render = async (view: SpecialistMarketplaceView): Promise<void> => {
      await act(async () =>
        root.render(
          <SpecialistMarketplace
            key={view.kind === 'marketplace-release' ? view.id : view.kind}
            view={view}
            onNavigate={onNavigate}
          />
        )
      )
    }
    await render(detail(listingA.id))
    await render(detail(listingB.id))
    await render({ kind: 'marketplace' })
    const buttons = (): HTMLButtonElement[] => [
      ...container.querySelectorAll<HTMLButtonElement>('.skill-marketplace-install-action')
    ]
    const ids = vi
      .mocked(window.api.specialist.prepareMarketplaceInstall)
      .mock.calls.map(([request]) => request.progressId)
    expect(ids[0]).not.toBe(ids[1])
    await act(async () => {
      for (const [index, listing] of [listingA, listingB].entries()) {
        useSpecialistMarketplaceInstallStore.getState().reportProgress({
          sourceId: listing.sourceId,
          specialistId: listing.id,
          version: listing.version,
          progressId: ids[index],
          transferred: index === 0 ? 100 : 40,
          total: 100,
          percent: index === 0 ? 100 : 40
        })
      }
    })
    expect(buttons().map((button) => button.textContent)).toEqual(['Installing…', 'Installing…'])
    expect(buttons()[0].classList.contains('w-20')).toBe(true)
    expect(buttons()[0].querySelector<HTMLElement>('[aria-hidden="true"]')?.style.width).toBe(
      '100%'
    )
    expect(buttons()[1].querySelector<HTMLElement>('[aria-hidden="true"]')?.style.width).toBe('40%')
    const secondButton = buttons()[1]
    const mutations = vi.fn()
    const observer = new MutationObserver(mutations)
    observer.observe(secondButton, { childList: true, subtree: true, attributes: true })
    const refresh = deferred<MarketplaceSnapshot>()
    vi.mocked(window.api.specialist.listMarketplace).mockReturnValueOnce(refresh.promise)
    await act(async () =>
      first.resolve({
        release,
        package: { candidateToken: 'first', diagnostics: [], installable: true }
      })
    )
    expect(buttons()[0].textContent).toContain('Installing…')
    expect(buttons()[1]).toBe(secondButton)
    expect(buttons()[1].textContent).toBe('Installing…')
    expect(mutations).not.toHaveBeenCalled()
    observer.disconnect()
    // Even an old snapshot must not undo a successful installation receipt.
    await act(async () => refresh.resolve(catalog))
    expect(buttons()[0].textContent).toBe('Installed')
    expect(buttons()[1].textContent).toBe('Installing…')
    expect(onNavigate).not.toHaveBeenCalled()
    await act(async () => buttons()[1].click())
    expect(onNavigate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'marketplace-release',
        id: listingB.id
      })
    )
    await render(detail(listingB.id))
    expect(window.api.specialist.prepareMarketplaceInstall).toHaveBeenCalledTimes(2)
    await act(async () => second.reject(new Error('download failed')))
  })

  it('filters Marketplace cards with trust and update filters', async () => {
    window.api.specialist.listMarketplace = vi.fn().mockResolvedValue({
      sources: [
        snapshot.sources[0],
        {
          id: 'official-source',
          kind: 'github' as const,
          name: 'Official Marketplace',
          repositoryUrl: 'https://github.com/example/official',
          ref: 'published',
          trust: 'official' as const,
          keyId: 'official-2026-01',
          keyFingerprint: 'b'.repeat(64),
          removable: false
        }
      ],
      specialists: [
        { ...snapshot.specialists[0] },
        {
          sourceId: 'official-source',
          sourceName: 'Official Marketplace',
          sourceTrust: 'official' as const,
          id: 'official-specialist',
          displayName: 'Official Specialist',
          summary: 'Maintained workflows.',
          publisher: { id: 'aipoch', name: 'Aipoch' },
          version: '2.0.0',
          installedVersion: '1.0.0',
          updateAvailable: true
        }
      ],
      failures: []
    })

    await act(async () => {
      root.render(<SpecialistMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    })

    expect(container.querySelector('ul.grid')).not.toBeNull()
    await openFilter()
    expect(filterOption('All').textContent).toContain('2')
    expect(filterOption('Official').textContent).toContain('1')
    expect(filterOption('Community').textContent).toContain('1')
    expect(filterOption('Updates available').textContent).toContain('1')
    await act(async () => {
      fireEvent.click(filterOption('All'))
    })
    expect(container.textContent).toContain('Example Specialist')
    expect(container.textContent).toContain('Official Specialist')
    expect(container.textContent).toContain('Update available')

    await selectFilter('Official')
    expect(container.textContent).not.toContain('Example Specialist')
    expect(container.textContent).toContain('Official Specialist')

    await selectFilter('Updates available')
    expect(container.textContent).not.toContain('Example Specialist')
    expect(container.textContent).toContain('Official Specialist')

    await selectFilter('All')
    expect(container.textContent).toContain('Example Specialist')
    expect(container.textContent).toContain('Official Specialist')
  })

  it('offers a way back when a filter leaves no Specialists, and hides the empty updates option', async () => {
    await act(async () => {
      root.render(<SpecialistMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    })

    await openFilter()
    expect(filterOption('Updates available')).toBeUndefined()
    await act(async () => {
      fireEvent.click(filterOption('Official'))
    })
    expect(container.textContent).toContain('No Specialists match this filter.')
    expect(container.textContent).not.toContain('Example Specialist')

    await act(async () => {
      fireEvent.click(
        Array.from(container.querySelectorAll('button')).find(
          (button) => button.textContent?.trim() === 'Show all'
        )!
      )
    })
    expect(container.textContent).toContain('Example Specialist')
  })

  it('keeps the current listings visible while a manual refresh retries the latest data', async () => {
    const refresh = deferred<MarketplaceSnapshot>()
    window.api.specialist.listMarketplace = vi
      .fn()
      .mockResolvedValueOnce(snapshot)
      .mockReturnValueOnce(refresh.promise)

    await act(async () => {
      root.render(<SpecialistMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    })

    const refreshButton = container.querySelector<HTMLButtonElement>('[aria-label="Refresh"]')
    await act(async () => {
      fireEvent.click(refreshButton!)
      await Promise.resolve()
    })
    expect(refreshButton?.disabled).toBe(true)
    expect(container.textContent).toContain('Example Specialist')

    await act(async () => {
      refresh.reject(new Error('offline'))
      await refresh.promise.catch(() => undefined)
    })
    expect(refreshButton?.disabled).toBe(false)
    expect(container.textContent).toContain('Example Specialist')
    expect(container.textContent).toContain(
      'Could not refresh Marketplace. Showing the last available data.'
    )
  })

  it('shows the last listings immediately with a visible refresh when returning from a release', async () => {
    const refresh = deferred<MarketplaceSnapshot>()
    window.api.specialist.listMarketplace = vi
      .fn()
      .mockResolvedValueOnce(snapshot)
      .mockReturnValueOnce(refresh.promise)
    window.api.specialist.getMarketplaceRelease = vi.fn().mockResolvedValue(release)

    await act(async () => {
      root.render(<SpecialistMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    })
    expect(container.textContent).toContain('Example Specialist')

    await act(async () => {
      root.render(
        <SpecialistMarketplace
          view={{
            kind: 'marketplace-release',
            sourceId: 'github-example',
            id: 'example-specialist',
            version: '2.0.0'
          }}
          onNavigate={vi.fn()}
        />
      )
    })
    await act(async () => {
      root.render(<SpecialistMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    // Re-entering keeps the last snapshot on screen instead of a full-screen loader, with a
    // status line making the in-flight refresh visible.
    expect(container.textContent).not.toContain('Loading Marketplace…')
    expect(container.textContent).toContain('Example Specialist')
    expect(container.textContent).toContain('Refreshing Marketplace…')

    await act(async () => {
      refresh.resolve(snapshot)
      await refresh.promise
    })
    expect(container.textContent).not.toContain('Refreshing Marketplace…')
  })

  it('labels the data age once a refresh settles', async () => {
    window.api.specialist.listMarketplace = vi.fn().mockResolvedValue({
      ...snapshot,
      sources: [{ ...snapshot.sources[0], lastRefreshedAt: '2026-08-19T00:00:00.000Z' }]
    })

    await act(async () => {
      root.render(<SpecialistMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    })

    expect(container.textContent).toMatch(/Updated /)
  })

  it('shows signing identity before a GitHub source can be trusted and added', async () => {
    await act(async () => {
      root.render(
        <SpecialistMarketplace view={{ kind: 'marketplace-sources' }} onNavigate={vi.fn()} />
      )
    })

    const dialog = document.body.querySelector('[role="dialog"]')!
    expect(dialog.querySelector('#marketplace-repository')).toBeNull()
    expect(container.textContent).toContain('Example Specialist')
    await act(async () => {
      fireEvent.click(
        Array.from(dialog.querySelectorAll('button')).find(
          (button) => button.textContent === 'Add source'
        )!
      )
    })
    const input = dialog.querySelector<HTMLInputElement>('#marketplace-repository')!
    expect(document.activeElement).toBe(input)
    await act(async () => {
      fireEvent.change(input, { target: { value: 'https://github.com/example/marketplace' } })
      fireEvent.submit(dialog.querySelector('form')!)
    })
    expect(dialog.textContent).toContain('Signing key fingerprint')
    expect(dialog.textContent).toContain('a'.repeat(64))
    await act(async () => {
      fireEvent.change(input, {
        target: { value: 'https://github.com/example/marketplace/tree/main' }
      })
    })
    expect(dialog.textContent).not.toContain('Trust and add source')
    expect(window.api.specialist.cancelMarketplaceCandidate).toHaveBeenCalledWith({
      candidateToken: 'candidate'
    })
    await act(async () => fireEvent.submit(dialog.querySelector('form')!))
    await act(async () => fireEvent.submit(dialog.querySelector('form')!))
    expect(dialog.querySelector('form')).toBeNull()
    expect(document.activeElement?.textContent).toBe('Add source')
    expect(window.api.specialist.addMarketplaceSource).toHaveBeenCalledWith({
      candidateToken: 'candidate'
    })
  })

  it('uses the shared tooltip-backed danger action for source removal', async () => {
    const installed: SpecialistListItem = {
      kind: 'custom',
      id: 'example-specialist',
      name: 'EXAMPLE_SPECIALIST',
      displayName: 'Example Specialist',
      description: 'Focused research workflows.',
      systemPrompt: 'Review the evidence.',
      enabled: true,
      capabilityMode: 'selected',
      fullAccess: { excludedSkillIds: [], excludedConnectorIds: [], connectorTools: [] },
      selectedCapabilities: { skillIds: [], connectorIds: [], connectorTools: [] },
      revision: 1,
      origin: 'marketplace',
      marketplaceProvenance: {
        sourceId: 'github-example',
        publisher: 'Example Publisher',
        version: '1.0.0'
      }
    }
    useSpecialistStore.setState({ items: [installed] })

    await act(async () => {
      root.render(
        <SpecialistMarketplace view={{ kind: 'marketplace-sources' }} onNavigate={vi.fn()} />
      )
    })

    const remove = document.body.querySelector<HTMLButtonElement>(
      '[aria-label="Remove Example Marketplace"]'
    )
    expect(remove?.getAttribute('data-state')).toBe('closed')
    expect(remove?.className).toContain('hover:text-destructive')

    await act(async () => fireEvent.click(remove!))
    expect(window.api.specialist.removeMarketplaceSource).not.toHaveBeenCalled()
    expect(document.body.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Example Specialist'
    )
    expect(document.body.textContent).toContain('will remain installed')

    await act(async () => {
      fireEvent.click(
        Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
          (button) =>
            button.textContent === 'Remove source' &&
            button.closest('[role="alertdialog"]') !== null
        )!
      )
    })
    expect(window.api.specialist.removeMarketplaceSource).toHaveBeenCalledWith({
      sourceId: 'github-example'
    })
  })

  it('opens an installed Marketplace Specialist instead of starting another install', async () => {
    const onNavigate = vi.fn()
    window.api.specialist.listMarketplace = vi.fn().mockResolvedValue({
      ...snapshot,
      specialists: [{ ...snapshot.specialists[0], installedVersion: '1.0.0' }]
    })

    await act(async () => {
      root.render(<SpecialistMarketplace view={{ kind: 'marketplace' }} onNavigate={onNavigate} />)
    })

    expect(container.textContent).toContain('Installed')
    const installedAction = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Installed'
    )
    expect(installedAction?.querySelector('.resource-installed-action-label')).toMatchObject({
      dataset: { installedLabel: 'Installed', uninstallLabel: 'Uninstall' }
    })
    await act(async () => fireEvent.pointerEnter(installedAction!))
    expect(installedAction?.getAttribute('data-installed')).toBe('true')
    await act(async () => fireEvent.pointerLeave(installedAction!))
    const focusMatch = vi.spyOn(installedAction!, 'matches').mockReturnValue(true)
    await act(async () => fireEvent.focusIn(installedAction!))
    expect(installedAction?.getAttribute('data-installed')).toBe('true')
    focusMatch.mockRestore()
    fireEvent.click(
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'View details'
      )!
    )
    expect(onNavigate).toHaveBeenCalledWith({ kind: 'edit', id: 'example-specialist' })
  })

  it('disables uninstall actions while another deletion is pending but leaves installs available', async () => {
    const installed = { ...snapshot.specialists[0], installedVersion: '1.0.0' }
    window.api.specialist.listMarketplace = vi.fn().mockResolvedValue({
      ...snapshot,
      specialists: [installed, { ...snapshot.specialists[0], id: 'available' }]
    })
    useSpecialistStore.setState({
      items: [{ id: installed.id, kind: 'custom', origin: 'marketplace' } as SpecialistListItem]
    })
    await act(async () =>
      root.render(
        <SpecialistMarketplace
          view={{ kind: 'marketplace' }}
          onNavigate={vi.fn()}
          onUninstall={vi.fn()}
          uninstallBusy
          uninstallBusyId="another"
        />
      )
    )
    const buttons = [
      ...container.querySelectorAll<HTMLButtonElement>('.skill-marketplace-install-action')
    ]
    expect(buttons[0].disabled).toBe(true)
    expect(buttons[0].textContent).toBe('Installed')
    expect(buttons[1].disabled).toBe(false)
  })

  it('dismisses the uninstall preview with Escape without opening confirmation', async () => {
    window.api.specialist.listMarketplace = vi.fn().mockResolvedValue({
      ...snapshot,
      specialists: [{ ...snapshot.specialists[0], installedVersion: '1.0.0' }]
    })
    useSpecialistStore.setState({
      items: [
        { id: 'example-specialist', kind: 'custom', origin: 'marketplace' } as SpecialistListItem
      ]
    })
    const onUninstall = vi.fn()
    await act(async () =>
      root.render(
        <SpecialistMarketplace
          view={{ kind: 'marketplace' }}
          onNavigate={vi.fn()}
          onUninstall={onUninstall}
        />
      )
    )
    const button = container.querySelector<HTMLButtonElement>('.skill-marketplace-install-action')!
    await act(async () => fireEvent.pointerEnter(button))
    expect(button.getAttribute('data-installed')).toBe('false')
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    await act(async () => button.dispatchEvent(escape))
    expect(escape.defaultPrevented).toBe(true)
    expect(button.getAttribute('data-installed')).toBe('true')
    expect(onUninstall).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    'uses the live receipt when stale details reopen (auto install: %s)',
    async (installRequested) => {
      window.api.specialist.getMarketplaceRelease = vi.fn().mockResolvedValue(release)
      useMarketplaceStore.setState({
        snapshot: {
          ...snapshot,
          specialists: [{ ...snapshot.specialists[0], version: '2.0.0', installedVersion: '2.0.0' }]
        }
      })

      await act(async () => {
        root.render(
          <SpecialistMarketplace
            view={{
              kind: 'marketplace-release',
              sourceId: 'github-example',
              id: 'example-specialist',
              version: '2.0.0',
              installedVersion: undefined,
              installRequested
            }}
            onNavigate={vi.fn()}
          />
        )
      })

      expect(container.textContent).toContain('Installed')
      expect(
        Array.from(container.querySelectorAll('button')).find((button) =>
          button.textContent?.includes('Manage')
        )
      ).toBeDefined()
      expect(container.textContent).not.toContain('Install Specialist')
      expect(window.api.specialist.prepareMarketplaceInstall).not.toHaveBeenCalled()
    }
  )

  it('does not offer a newer catalog update from an older installed release detail', async () => {
    window.api.specialist.getMarketplaceRelease = vi.fn().mockResolvedValue(release)
    const onNavigate = vi.fn()
    useMarketplaceStore.setState({
      snapshot: {
        ...snapshot,
        specialists: [
          {
            ...snapshot.specialists[0],
            version: '3.0.0',
            installedVersion: '2.0.0',
            updateAvailable: true
          }
        ]
      }
    })
    await act(async () =>
      root.render(
        <SpecialistMarketplace
          view={{
            kind: 'marketplace-release',
            sourceId: 'github-example',
            id: 'example-specialist',
            version: '2.0.0',
            installedVersion: '2.0.0'
          }}
          onNavigate={onNavigate}
        />
      )
    )
    expect(container.textContent).not.toContain('Update Specialist')
    await act(async () =>
      fireEvent.click(
        [...container.querySelectorAll('button')].find((button) => button.textContent === 'Manage')!
      )
    )
    expect(onNavigate).toHaveBeenCalledWith({ kind: 'edit', id: 'example-specialist' })
    expect(window.api.specialist.prepareMarketplaceInstall).not.toHaveBeenCalled()
  })

  it('keeps capability details collapsed while allowing every optional Skill to remain deselected', async () => {
    window.api.specialist.getMarketplaceRelease = vi.fn().mockResolvedValue({
      ...release,
      skills: [
        {
          id: 'example-skill',
          name: 'example-skill',
          displayName: 'Example Skill',
          description: 'Optional workflow.',
          fileCount: 1,
          uncompressedBytes: 100
        }
      ]
    })

    await act(async () => {
      root.render(
        <SpecialistMarketplace
          view={{
            kind: 'marketplace-release',
            sourceId: 'github-example',
            id: 'example-specialist',
            version: '2.0.0'
          }}
          onNavigate={vi.fn()}
        />
      )
    })

    expect(window.api.specialist.prepareMarketplaceInstall).not.toHaveBeenCalled()
    expect(container.textContent).toContain('0 of 1 included')
    expect(container.textContent).toContain('Publisher: Example Publisher')
    expect(container.textContent).toContain('Author: Example Author')
    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(0)
    const skills = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Skills')
    )
    const connectors = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Connectors')
    )
    expect(skills?.querySelector('.lucide-scroll-text')).not.toBeNull()
    expect(connectors?.querySelector('svg > rect[x="14.5"]')).not.toBeNull()
    expect(skills?.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(skills!)
    expect(skills?.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(1)
    expect(
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Install Specialist')
      )?.disabled
    ).toBe(false)
  })

  it('disables Marketplace write actions when the host surface omits them (Remote Web)', async () => {
    const specialistApi = window.api.specialist as unknown as Record<string, unknown>
    delete specialistApi.prepareMarketplaceInstall
    delete specialistApi.inspectGitHubMarketplaceSource
    window.api.specialist.getMarketplaceRelease = vi.fn().mockResolvedValue(release)

    await act(async () => {
      root.render(
        <SpecialistMarketplace view={{ kind: 'marketplace-sources' }} onNavigate={vi.fn()} />
      )
    })
    expect(
      [
        ...container.querySelectorAll<HTMLButtonElement>('li.resource-marketplace-card button')
      ].find((button) => button.textContent === 'Install')?.disabled
    ).toBe(true)
    const dialog = document.body.querySelector('[role="dialog"]')!
    expect(dialog.querySelector('#marketplace-repository')).toBeNull()
    expect(
      Array.from(dialog.querySelectorAll('button')).find(
        (button) => button.textContent === 'Add source'
      )?.disabled
    ).toBe(true)

    await act(async () => {
      root.render(
        <SpecialistMarketplace
          view={{
            kind: 'marketplace-release',
            sourceId: 'github-example',
            id: 'example-specialist',
            version: '2.0.0'
          }}
          onNavigate={vi.fn()}
        />
      )
    })
    fireEvent.click(
      Array.from(container.querySelectorAll('button')).find((item) =>
        item.textContent?.includes('Skills')
      )!
    )
    const install = Array.from(container.querySelectorAll('button')).find((item) =>
      item.textContent?.includes('Install Specialist')
    )
    expect(install).toBeDefined()
    expect(install!.disabled).toBe(true)
  })

  it('omits Author when a Marketplace listing does not declare one', async () => {
    window.api.specialist.listMarketplace = vi.fn().mockResolvedValue({
      ...snapshot,
      specialists: [{ ...snapshot.specialists[0], author: undefined }]
    })

    await act(async () => {
      root.render(<SpecialistMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    })

    expect(container.textContent).not.toContain('Author:')

    window.api.specialist.getMarketplaceRelease = vi
      .fn()
      .mockResolvedValue({ ...release, author: undefined })
    await act(async () => {
      root.render(
        <SpecialistMarketplace
          view={{
            kind: 'marketplace-release',
            sourceId: 'github-example',
            id: 'example-specialist',
            version: '2.0.0'
          }}
          onNavigate={vi.fn()}
        />
      )
    })

    expect(container.textContent).not.toContain('Author:')
  })

  it('labels verified cached Marketplace data without hiding its listings', async () => {
    window.api.specialist.listMarketplace = vi.fn().mockResolvedValue({
      ...snapshot,
      sources: [
        {
          ...snapshot.sources[0],
          lastRefreshedAt: '2026-08-18T00:00:00.000Z',
          usingCachedMetadata: true
        }
      ]
    })

    await act(async () => {
      root.render(<SpecialistMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    })

    expect(container.textContent).toContain('Showing verified cached data')
    expect(container.textContent).toContain('Example Marketplace')
    expect(container.textContent).toContain('Example Specialist')
  })

  it.each([false, true])(
    'preserves update confirmation with card installation %s',
    async (installRequested) => {
      const onNavigate = vi.fn()
      window.api.specialist.getMarketplaceRelease = vi.fn().mockResolvedValue(release)
      window.api.specialist.prepareMarketplaceInstall = vi.fn().mockResolvedValue({
        release: {},
        package: {
          candidateToken: 'update-candidate',
          diagnostics: [],
          installable: true,
          overwrite: {
            id: 'example-specialist',
            target: 'custom',
            currentVersion: '1.0.0',
            incomingVersion: '2.0.0',
            modifiedSinceImport: true,
            hasImportBaseline: true
          }
        }
      })
      window.api.specialist.installMarketplace = vi.fn().mockResolvedValue({
        status: 'installed',
        specialist: { id: 'example-specialist' }
      })

      await act(async () => {
        root.render(
          <SpecialistMarketplace
            view={{
              kind: 'marketplace-release',
              sourceId: 'github-example',
              id: 'example-specialist',
              version: '2.0.0',
              installedVersion: '1.0.0',
              updateAvailable: true,
              installRequested
            }}
            onNavigate={onNavigate}
          />
        )
      })
      if (!installRequested) {
        await act(async () => {
          fireEvent.click(
            [...container.querySelectorAll('button')].find((button) =>
              button.textContent?.includes('Update Specialist')
            )!
          )
        })
      }
      expect(window.api.specialist.installMarketplace).not.toHaveBeenCalled()
      expect(container.textContent).toContain('Package verified')
      expect(container.textContent).toContain('Resolve the items below')
      expect(container.textContent).toContain('Update from v1.0.0 to v2.0.0')
      expect(container.textContent).toContain('Local changes')
      expect(container.textContent).not.toContain('Back to Marketplace')
      await act(async () => {
        fireEvent.click(
          Array.from(container.querySelectorAll('button')).find((button) =>
            button.textContent?.includes('Replace local changes')
          )!
        )
      })
      expect(window.api.specialist.installMarketplace).toHaveBeenCalledWith({
        candidateToken: 'update-candidate',
        confirmOverwrite: true,
        skillConflictResolutions: []
      })
      expect(onNavigate).toHaveBeenCalledWith({ kind: 'list' })
    }
  )

  it('discards a prepared candidate when capability selections change', async () => {
    const releaseWithSkill = {
      ...release,
      defaultSkillIds: ['analysis-skill'],
      skills: [
        {
          id: 'analysis-skill',
          displayName: 'Analysis Skill',
          description: 'Analyzes research evidence.'
        }
      ]
    }
    window.api.specialist.getMarketplaceRelease = vi.fn().mockResolvedValue(releaseWithSkill)
    window.api.specialist.prepareMarketplaceInstall = vi
      .fn()
      .mockResolvedValueOnce({
        release: releaseWithSkill,
        package: {
          candidateToken: 'stale-candidate',
          diagnostics: [],
          installable: true,
          overwrite: {
            id: 'example-specialist',
            target: 'custom',
            currentVersion: '1.0.0',
            incomingVersion: '2.0.0',
            modifiedSinceImport: true,
            hasImportBaseline: true
          }
        }
      })
      .mockResolvedValueOnce({
        release: releaseWithSkill,
        package: { candidateToken: 'fresh-candidate', diagnostics: [], installable: true }
      })
    window.api.specialist.installMarketplace = vi.fn().mockResolvedValue({
      status: 'installed',
      specialist: { id: 'example-specialist' }
    })

    await act(async () => {
      root.render(
        <SpecialistMarketplace
          view={{
            kind: 'marketplace-release',
            sourceId: 'github-example',
            id: 'example-specialist',
            version: '2.0.0'
          }}
          onNavigate={vi.fn()}
        />
      )
    })
    await act(async () => {
      fireEvent.click(
        Array.from(container.querySelectorAll('button')).find((button) =>
          button.textContent?.includes('Install Specialist')
        )!
      )
    })
    expect(container.textContent).toContain('Replace local changes')

    fireEvent.click(
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Skills')
      )!
    )
    fireEvent.click(container.querySelector<HTMLInputElement>('input[type="checkbox"]')!)

    expect(window.api.specialist.cancelMarketplaceCandidate).toHaveBeenCalledWith({
      candidateToken: 'stale-candidate'
    })
    expect(container.textContent).not.toContain('Replace local changes')

    await act(async () => {
      fireEvent.click(
        Array.from(container.querySelectorAll('button')).find((button) =>
          button.textContent?.includes('Install Specialist')
        )!
      )
    })

    expect(window.api.specialist.prepareMarketplaceInstall).toHaveBeenNthCalledWith(1, {
      sourceId: 'github-example',
      specialistId: 'example-specialist',
      version: '2.0.0',
      progressId: expect.any(String),
      selectedSkillIds: ['analysis-skill'],
      selectedConnectorIds: []
    })
    expect(window.api.specialist.prepareMarketplaceInstall).toHaveBeenNthCalledWith(2, {
      sourceId: 'github-example',
      specialistId: 'example-specialist',
      version: '2.0.0',
      progressId: expect.any(String),
      selectedSkillIds: [],
      selectedConnectorIds: []
    })
    expect(window.api.specialist.installMarketplace).toHaveBeenCalledWith({
      candidateToken: 'fresh-candidate',
      skillConflictResolutions: []
    })
  })

  it('restores the exact capability selection of a retained candidate after reopening', async () => {
    const selectedRelease = {
      ...release,
      defaultSkillIds: ['analysis-skill'],
      skills: [{ id: 'analysis-skill', displayName: 'Analysis Skill', description: '' }],
      defaultConnectorIds: ['optional-connector'],
      connectors: [{ id: 'optional-connector', required: false }]
    }
    window.api.specialist.getMarketplaceRelease = vi.fn().mockResolvedValue(selectedRelease)
    window.api.specialist.prepareMarketplaceInstall = vi.fn().mockResolvedValue({
      release: selectedRelease,
      package: {
        candidateToken: 'retained-selection',
        diagnostics: [],
        installable: true,
        overwrite: {
          id: 'example-specialist',
          target: 'custom',
          currentVersion: '1.0.0',
          incomingVersion: '2.0.0',
          modifiedSinceImport: true,
          hasImportBaseline: true
        }
      }
    })
    window.api.specialist.installMarketplace = vi.fn().mockResolvedValue({
      status: 'installed',
      specialist: { id: 'example-specialist' }
    })
    const detail = {
      kind: 'marketplace-release' as const,
      sourceId: 'github-example',
      id: 'example-specialist',
      version: '2.0.0'
    }
    const render = async (key: string): Promise<void> => {
      await act(async () =>
        root.render(<SpecialistMarketplace key={key} view={detail} onNavigate={vi.fn()} />)
      )
    }
    const click = async (label: string): Promise<void> => {
      await act(async () =>
        fireEvent.click(
          [...container.querySelectorAll('button')].find((button) =>
            button.textContent?.startsWith(label)
          )!
        )
      )
    }
    await render('first')
    await click('Skills')
    await click('Connectors')
    await act(async () => {
      for (const checkbox of container.querySelectorAll<HTMLInputElement>(
        'input[type="checkbox"]'
      )) {
        fireEvent.click(checkbox)
      }
    })
    await click('Install Specialist')
    expect(window.api.specialist.prepareMarketplaceInstall).toHaveBeenCalledWith(
      expect.objectContaining({ selectedSkillIds: [], selectedConnectorIds: [] })
    )
    await render('reopened')
    await click('Skills')
    await click('Connectors')
    expect(
      [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].map(
        (input) => input.checked
      )
    ).toEqual([false, false])
    await click('Replace local changes')
    expect(window.api.specialist.prepareMarketplaceInstall).toHaveBeenCalledOnce()
    expect(window.api.specialist.installMarketplace).toHaveBeenCalledWith({
      candidateToken: 'retained-selection',
      confirmOverwrite: true,
      skillConflictResolutions: []
    })
  })

  it('does not present a provenance-pending installation as fully complete', async () => {
    const onNavigate = vi.fn()
    window.api.specialist.getMarketplaceRelease = vi.fn().mockResolvedValue(release)
    window.api.specialist.prepareMarketplaceInstall = vi.fn().mockResolvedValue({
      release,
      package: { candidateToken: 'pending-provenance', diagnostics: [], installable: true }
    })
    window.api.specialist.installMarketplace = vi.fn().mockResolvedValue({
      status: 'installed',
      specialist: { id: 'example-specialist' },
      provenanceLinked: false
    })

    await act(async () => {
      root.render(
        <SpecialistMarketplace
          view={{
            kind: 'marketplace-release',
            sourceId: 'github-example',
            id: 'example-specialist',
            version: '2.0.0'
          }}
          onNavigate={onNavigate}
        />
      )
    })
    await act(async () => {
      fireEvent.click(
        Array.from(container.querySelectorAll('button')).find((button) =>
          button.textContent?.includes('Install Specialist')
        )!
      )
    })

    expect(onNavigate).not.toHaveBeenCalled()
    expect(container.textContent).toContain(
      'This Specialist was installed, but Marketplace status is still being recovered.'
    )
    expect(container.textContent).not.toContain('Package verified')
    fireEvent.click(
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Back to Marketplace')
      )!
    )
    expect(onNavigate).toHaveBeenCalledWith({ kind: 'marketplace' })

    await act(async () => {
      root.render(
        <SpecialistMarketplace
          view={{
            kind: 'marketplace-release',
            sourceId: 'github-example',
            id: 'another-specialist',
            version: '1.0.0'
          }}
          onNavigate={onNavigate}
        />
      )
      await Promise.resolve()
    })
    expect(container.textContent).not.toContain('Marketplace status is still being recovered.')
  })

  it('requires a fresh download after an installation attempt consumes its candidate', async () => {
    window.api.specialist.getMarketplaceRelease = vi.fn().mockResolvedValue(release)
    window.api.specialist.prepareMarketplaceInstall = vi.fn().mockResolvedValue({
      release,
      package: { candidateToken: 'consumed-candidate', diagnostics: [], installable: true }
    })
    window.api.specialist.installMarketplace = vi.fn().mockResolvedValue({
      status: 'failed',
      code: 'commit-failed'
    })

    await act(async () => {
      root.render(
        <SpecialistMarketplace
          view={{
            kind: 'marketplace-release',
            sourceId: 'github-example',
            id: 'example-specialist',
            version: '2.0.0'
          }}
          onNavigate={vi.fn()}
        />
      )
    })
    await act(async () => {
      fireEvent.click(
        Array.from(container.querySelectorAll('button')).find((button) =>
          button.textContent?.includes('Install Specialist')
        )!
      )
    })

    expect(container.textContent).toContain(
      'Installation failed and the previous data was restored. Preview the ZIP again before retrying.'
    )
    expect(container.textContent).toContain('Preview again')
    expect(container.textContent).not.toContain('Package verified')
    expect(container.textContent).toContain('Install Specialist')
    expect(window.api.specialist.cancelMarketplaceCandidate).toHaveBeenCalledWith({
      candidateToken: 'consumed-candidate'
    })
  })

  it('prepares a fresh candidate after a thrown install failure and reopening details', async () => {
    window.api.specialist.getMarketplaceRelease = vi.fn().mockResolvedValue(release)
    window.api.specialist.prepareMarketplaceInstall = vi
      .fn()
      .mockResolvedValueOnce({
        release,
        package: { candidateToken: 'consumed', diagnostics: [], installable: true }
      })
      .mockResolvedValueOnce({
        release,
        package: { candidateToken: 'fresh', diagnostics: [], installable: true }
      })
    window.api.specialist.installMarketplace = vi
      .fn()
      .mockRejectedValueOnce(new Error('install failed'))
      .mockResolvedValueOnce({
        status: 'installed',
        specialist: { id: 'example-specialist' },
        provenanceLinked: true
      })
    const detail = {
      kind: 'marketplace-release' as const,
      sourceId: 'github-example',
      id: 'example-specialist',
      version: '2.0.0'
    }
    const render = async (key: string): Promise<void> => {
      await act(async () =>
        root.render(<SpecialistMarketplace key={key} view={detail} onNavigate={vi.fn()} />)
      )
    }
    const clickInstall = async (): Promise<void> => {
      await act(async () =>
        fireEvent.click(
          [...container.querySelectorAll('button')].find(
            (button) => button.textContent === 'Install Specialist'
          )!
        )
      )
    }
    await render('first')
    await clickInstall()
    expect(container.textContent).toContain('Could not install this Specialist.')
    expect(container.textContent).not.toContain('Package verified')
    expect(window.api.specialist.cancelMarketplaceCandidate).toHaveBeenCalledWith({
      candidateToken: 'consumed'
    })
    await render('reopened')
    await clickInstall()
    expect(window.api.specialist.prepareMarketplaceInstall).toHaveBeenCalledTimes(2)
    expect(window.api.specialist.installMarketplace).toHaveBeenLastCalledWith({
      candidateToken: 'fresh',
      skillConflictResolutions: []
    })
  })

  it.each(['preview', 'failure', 'recovery'] as const)(
    'restores background %s state on card re-entry without another download',
    async (outcome) => {
      const prepared =
        deferred<Awaited<ReturnType<typeof window.api.specialist.prepareMarketplaceInstall>>>()
      window.api.specialist.getMarketplaceRelease = vi.fn().mockResolvedValue(release)
      window.api.specialist.prepareMarketplaceInstall = vi.fn().mockReturnValue(prepared.promise)
      window.api.specialist.installMarketplace =
        outcome === 'failure'
          ? vi.fn().mockRejectedValue(new Error('offline'))
          : vi.fn().mockResolvedValue({
              status: 'installed',
              specialist: { id: 'example-specialist' },
              provenanceLinked: false
            })
      const detail = {
        kind: 'marketplace-release' as const,
        sourceId: 'github-example',
        id: 'example-specialist',
        version: '2.0.0',
        installRequested: true
      }
      const render = async (key: string): Promise<void> => {
        await act(async () =>
          root.render(
            <SpecialistMarketplace
              key={key}
              view={key === 'closed' ? { kind: 'marketplace' } : detail}
              onNavigate={vi.fn()}
            />
          )
        )
      }
      await render('first')
      await render('closed')
      await act(async () =>
        prepared.resolve({
          release,
          package: {
            candidateToken: 'retained',
            diagnostics: [],
            installable: true,
            ...(outcome === 'preview'
              ? {
                  overwrite: {
                    id: 'example-specialist',
                    target: 'custom',
                    currentVersion: '1.0.0',
                    incomingVersion: '2.0.0',
                    modifiedSinceImport: true,
                    hasImportBaseline: true
                  }
                }
              : {})
          }
        })
      )
      await render('reopened')
      expect(window.api.specialist.prepareMarketplaceInstall).toHaveBeenCalledOnce()
      expect(container.textContent).toContain(
        outcome === 'preview'
          ? 'Replace local changes'
          : outcome === 'failure'
            ? 'Could not install this Specialist.'
            : 'Marketplace status is still being recovered.'
      )
      if (outcome === 'preview') {
        expect(window.api.specialist.installMarketplace).not.toHaveBeenCalled()
        await act(async () =>
          fireEvent.click(
            [...container.querySelectorAll('button')].find(
              (button) => button.textContent === 'Replace local changes'
            )!
          )
        )
        expect(window.api.specialist.prepareMarketplaceInstall).toHaveBeenCalledOnce()
        expect(window.api.specialist.installMarketplace).toHaveBeenCalledWith({
          candidateToken: 'retained',
          confirmOverwrite: true,
          skillConflictResolutions: []
        })
      }
    }
  )

  it.each(['desktop', 'web'])(
    'shows package download progress on %s only while preparing an install',
    async (surface) => {
      vi.useFakeTimers()
      const prepared =
        deferred<Awaited<ReturnType<typeof window.api.specialist.prepareMarketplaceInstall>>>()
      let reportProgress:
        Parameters<typeof window.api.specialist.onMarketplaceDownloadProgress>[0] | undefined
      window.api.specialist.getMarketplaceRelease = vi.fn().mockResolvedValue(release)
      const sample = {
        sourceId: 'github-example',
        specialistId: 'example-specialist',
        version: '2.0.0',
        progressId: '',
        transferred: 50,
        total: 100,
        percent: 50
      }
      const query = vi.fn().mockResolvedValue(sample)
      if (surface === 'desktop') {
        window.api.specialist.onMarketplaceDownloadProgress = vi.fn((listener) => {
          reportProgress = listener
          return vi.fn()
        })
      } else {
        window.api.specialist.getMarketplaceDownloadProgress = query
      }
      window.api.specialist.prepareMarketplaceInstall = vi.fn().mockReturnValue(prepared.promise)
      window.api.specialist.installMarketplace = vi.fn().mockResolvedValue({
        status: 'installed',
        specialist: { id: 'example-specialist' },
        provenanceLinked: true
      })

      await act(async () => {
        root.render(
          <SpecialistMarketplace
            view={{
              kind: 'marketplace-release',
              sourceId: 'github-example',
              id: 'example-specialist',
              version: '2.0.0'
            }}
            onNavigate={vi.fn()}
          />
        )
      })
      await act(async () => {
        fireEvent.click(
          Array.from(container.querySelectorAll('button')).find((button) =>
            button.textContent?.includes('Install Specialist')
          )!
        )
        await Promise.resolve()
      })

      expect(
        [...container.querySelectorAll('button')].find(
          (button) => button.textContent === 'Installing…'
        )?.disabled
      ).toBe(true)
      const progress = container.querySelector('[role="progressbar"]')
      expect(progress?.getAttribute('data-indeterminate')).toBe('true')
      sample.progressId = vi.mocked(
        window.api.specialist.prepareMarketplaceInstall
      ).mock.calls[0][0].progressId!

      await act(async () => {
        if (surface === 'desktop') reportProgress?.(sample)
        else await vi.advanceTimersByTimeAsync(500)
      })
      expect(progress?.getAttribute('aria-valuenow')).toBe('50')
      expect(container.textContent).toContain('50 B / 100 B / 50%')

      await act(async () => {
        prepared.resolve({
          release,
          package: { candidateToken: 'candidate', diagnostics: [], installable: true }
        })
        await prepared.promise
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
      })
      expect(query).toHaveBeenCalledTimes(surface === 'web' ? 1 : 0)
      expect(container.querySelector('[role="progressbar"]')).toBeNull()
      expect(window.api.specialist.installMarketplace).toHaveBeenCalledWith({
        candidateToken: 'candidate',
        skillConflictResolutions: []
      })
    }
  )

  it('continues a background installation after the release view is closed', async () => {
    const first =
      deferred<Awaited<ReturnType<typeof window.api.specialist.prepareMarketplaceInstall>>>()
    const listeners: Array<
      Parameters<typeof window.api.specialist.onMarketplaceDownloadProgress>[0]
    > = []
    window.api.specialist.getMarketplaceRelease = vi.fn().mockResolvedValue(release)
    window.api.specialist.onMarketplaceDownloadProgress = vi.fn((listener) => {
      listeners.push(listener)
      return () => {
        const index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      }
    })
    window.api.specialist.prepareMarketplaceInstall = vi.fn().mockReturnValue(first.promise)
    const detail = {
      kind: 'marketplace-release' as const,
      sourceId: 'github-example',
      id: 'example-specialist',
      version: '2.0.0'
    }
    const render = async (key: string): Promise<void> => {
      await act(async () => {
        root.render(
          <SpecialistMarketplace
            key={key}
            view={key === 'closed' ? { kind: 'marketplace' } : detail}
            onNavigate={vi.fn()}
          />
        )
      })
    }
    const clickInstall = async (): Promise<void> => {
      await act(async () => {
        fireEvent.click(
          Array.from(container.querySelectorAll('button')).find((button) =>
            button.textContent?.includes('Install Specialist')
          )!
        )
      })
    }

    await render('first')
    await clickInstall()
    const firstId = vi.mocked(window.api.specialist.prepareMarketplaceInstall).mock.calls[0][0]
      .progressId
    await render('closed')
    await render('retry')
    expect(window.api.specialist.prepareMarketplaceInstall).toHaveBeenCalledTimes(1)
    const secondId = vi.mocked(window.api.specialist.prepareMarketplaceInstall).mock.calls[0][0]
      .progressId
    expect(secondId).toBe(firstId)

    await act(async () => {
      listeners.forEach((listener) =>
        listener({
          sourceId: detail.sourceId,
          specialistId: detail.id,
          version: detail.version,
          progressId: firstId,
          transferred: 60,
          total: 100,
          percent: 60
        })
      )
    })
    expect(container.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe(
      '60'
    )
    await act(async () => {
      listeners.forEach((listener) =>
        listener({
          sourceId: detail.sourceId,
          specialistId: detail.id,
          version: detail.version,
          progressId: firstId,
          transferred: 10,
          total: 100,
          percent: 10
        })
      )
    })
    expect(container.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe(
      '10'
    )

    await act(async () => {
      first.reject(new Error('background download ended'))
      await first.promise.catch(() => undefined)
    })
  })

  it('shows the specific package validation reason and blocks installation', async () => {
    window.api.specialist.getMarketplaceRelease = vi.fn().mockResolvedValue(release)
    window.api.specialist.prepareMarketplaceInstall = vi.fn().mockResolvedValue({
      release,
      package: {
        candidateToken: 'invalid-package-candidate',
        diagnostics: [
          {
            severity: 'error',
            code: 'specialist.description-invalid',
            message: 'Description must be 1000 characters or fewer.',
            path: 'specialist.json'
          }
        ],
        installable: false
      }
    })

    await act(async () => {
      root.render(
        <SpecialistMarketplace
          view={{
            kind: 'marketplace-release',
            sourceId: 'github-example',
            id: 'example-specialist',
            version: '2.0.0'
          }}
          onNavigate={vi.fn()}
        />
      )
    })
    await act(async () => {
      fireEvent.click(
        Array.from(container.querySelectorAll('button')).find((button) =>
          button.textContent?.includes('Install Specialist')
        )!
      )
    })

    expect(container.textContent).toContain('Invalid description')
    expect(container.textContent).toContain(
      'The description must be a non-empty string within the length limit.'
    )
    expect(container.textContent).not.toContain('specialist.description-invalid')
    expect(container.textContent).not.toContain('Package verified')
    expect(
      Array.from(container.querySelectorAll('button')).find((button) =>
        button.textContent?.includes('Continue installation')
      )?.disabled
    ).toBe(true)
  })
  it('shows the integrity repair notice instead of treating corrupt data as an empty Marketplace', async () => {
    window.api.specialist.listMarketplace = vi
      .fn()
      .mockRejectedValue(new Error('MARKETPLACE_DOCUMENT_INTEGRITY: pending installations'))
    await act(async () => {
      root.render(<SpecialistMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    })
    expect(document.body.textContent).toContain(
      'Marketplace data needs repair. The original specialist-marketplace.json file has been preserved.'
    )
  })
})

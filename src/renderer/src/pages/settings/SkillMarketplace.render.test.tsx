import { ResourceDetailActionsProvider } from '../marketplace/ResourceDetailLayout'
// @vitest-environment jsdom
import { act } from 'react'
import { fireEvent } from '@testing-library/react'
import { preloadSourceEditor } from '@/components/source-editor/source-loader'
import { createTwoFilesPatch } from 'diff'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SkillMarketplace, type SkillMarketplaceView } from './SkillMarketplace'
import { filterSkillMarketplace, type SkillMarketplaceEntry } from './skill-marketplace-model'
import { useSettingsStore } from '@/stores/settings-store'
import type { SkillView } from '../../../../shared/settings'
import type { SkillMarketplaceSourceView } from '../../../../shared/skill-marketplace'

import {
  marketplaceCatalog,
  marketplaceDetail,
  marketplaceEntry
} from '../../../../shared/__fixtures__/skill-marketplace'

const entries: SkillMarketplaceEntry[] = Array.from({ length: 40 }, (_, index) => ({
  ...marketplaceEntry,
  id: 'skill-' + index,
  displayName: 'Skill ' + String(index).padStart(2, '0')
}))
const list = vi.fn().mockResolvedValue({ ok: true, value: { ...marketplaceCatalog, entries } })
const install = vi.fn()
const remove = vi.fn()
const toggle = vi.fn()
const installedSkill: SkillView = {
  id: 'imported-abstract-trimmer',
  name: 'abstract-trimmer',
  displayName: 'Abstract Trimmer',
  description: 'Trim abstracts',
  source: 'imported',
  updatedAt: '2026-09-13',
  enabled: true
}
const detail = vi.fn().mockImplementation(async ({ id }) => ({
  ok: true,
  value: {
    ...marketplaceDetail,
    installation: { kind: 'not-installed' },
    entry: entries.find((item) => item.id === id) ?? marketplaceEntry
  }
}))
let container: HTMLDivElement
let root: Root
beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  list.mockReset().mockResolvedValue({ ok: true, value: { ...marketplaceCatalog, entries } })
  install.mockReset()
  remove.mockReset()
  toggle.mockReset()
  detail.mockReset().mockImplementation(async ({ id }) => ({
    ok: true,
    value: {
      ...marketplaceDetail,
      installation: { kind: 'not-installed' },
      entry: entries.find((item) => item.id === id) ?? marketplaceEntry
    }
  }))
  useSettingsStore.setState({ skills: [] })
  vi.stubGlobal('api', {
    settings: {
      listSkillMarketplace: list,
      getSkillMarketplaceDetail: detail,
      installSkillMarketplace: install,
      getSkillMarketplaceBatch: vi.fn().mockResolvedValue(null),
      startSkillMarketplaceBatch: vi.fn(),
      stopSkillMarketplaceBatch: vi.fn(),
      deleteSkill: remove,
      setSkillEnabled: toggle
    }
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

const select = async (label: string, value: string): Promise<void> => {
  const trigger = container.querySelector<HTMLElement>(`[role="combobox"][aria-label="${label}"]`)!
  await act(async () =>
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  )
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((node) =>
    node.textContent?.startsWith(value)
  )
  expect(option).toBeDefined()
  await act(async () => option!.click())
  // Finish Radix's asynchronous focus restoration before the next simulated action.
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger))
}

describe('Skill Marketplace', () => {
  it('opens details before installing a mutable latest entry', async () => {
    const latestEntry = { ...entries[0], version: 'latest' }
    list.mockResolvedValueOnce({
      ok: true,
      value: { ...marketplaceCatalog, entries: [latestEntry], installations: {} }
    })
    const onNavigate = vi.fn()
    await act(async () => {
      root.render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={onNavigate} />)
    })
    const detailsButton = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent === 'View details'
    )
    expect(detailsButton).toBeDefined()
    await act(async () => detailsButton!.click())
    expect(onNavigate).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'marketplace-detail',
        id: latestEntry.id,
        snapshotId: marketplaceCatalog.snapshotId
      })
    )
  })

  const detailView: SkillMarketplaceView = {
    kind: 'marketplace-detail',
    id: marketplaceEntry.id,
    displayName: marketplaceEntry.displayName,
    snapshotId: marketplaceCatalog.snapshotId
  }
  const installedDetail = {
    ...marketplaceDetail,
    installation: {
      kind: 'installed',
      version: '1.0.0',
      canUpdate: false,
      localSkillId: installedSkill.id
    }
  }
  const click = async (label: string, scope: ParentNode = container): Promise<void> => {
    const target = [
      ...scope.querySelectorAll<HTMLButtonElement | HTMLInputElement>(
        'button:not([role="tab"]), input[type="checkbox"], [role="menuitem"]'
      )
    ].find((button) => button.textContent === label || button.getAttribute('aria-label') === label)
    expect(target, label).toBeDefined()
    await act(async () => target!.click())
  }
  const pointer = async (
    target: Element,
    type: 'pointerover' | 'pointerout',
    pointerType = 'mouse'
  ): Promise<void> => {
    const event = new MouseEvent(type, { bubbles: true })
    Object.defineProperty(event, 'pointerType', { value: pointerType })
    await act(async () => target.dispatchEvent(event))
  }
  const clickCategoryChip = async (label: string): Promise<void> => {
    const categoryBar = container.querySelector('[data-slot="skill-marketplace-category-bar"]')
    expect(categoryBar).not.toBeNull()
    const target = [...categoryBar!.querySelectorAll<HTMLButtonElement>('button')].find((button) =>
      button.textContent?.startsWith(label)
    )
    expect(target, label).toBeDefined()
    await act(async () => target!.click())
  }
  it('keeps committed installation visible with a refresh warning and safely retries it', async () => {
    list.mockResolvedValue({
      ok: true,
      value: { ...marketplaceCatalog, entries: [entries[0]], installations: {} }
    })
    install
      .mockResolvedValueOnce({
        ok: true,
        value: {
          id: 'imported-one',
          status: 'imported',
          version: '1.0.0',
          refreshFailed: true
        }
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          id: 'imported-one',
          status: 'unchanged',
          version: '1.0.0'
        }
      })
    await act(async () => root.render(<SkillMarketplace view={detailView} onNavigate={vi.fn()} />))
    await click('Install')
    expect(container.textContent).toContain('Installed')
    expect(container.textContent).not.toContain('Skill installation failed')
    expect(container.textContent).toContain('Skills were installed, but runtime refresh failed.')
    await click('Retry')
    expect(install).toHaveBeenLastCalledWith({
      id: marketplaceEntry.id,
      snapshotId: marketplaceCatalog.snapshotId,
      expectedVersion: '1.0.0'
    })
    expect(container.textContent).not.toContain(
      'Skills were installed, but runtime refresh failed.'
    )
    expect(container.textContent).toContain('Installed')
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('reconciles drawer mutations from local receipts without resetting the list', async () => {
    list
      .mockResolvedValueOnce({
        ok: true,
        value: { ...marketplaceCatalog, entries, installations: {} }
      })
      .mockResolvedValueOnce({
        ok: true,
        value: {
          ...marketplaceCatalog,
          entries,
          installations: { 'skill-0': installedDetail.installation }
        }
      })
    const onNavigate = vi.fn()
    await act(async () =>
      root.render(
        <SkillMarketplace
          view={{ kind: 'marketplace' }}
          onNavigate={onNavigate}
          localRevisionKey={0}
        />
      )
    )
    await click('Load more')
    await act(async () =>
      root.render(
        <SkillMarketplace
          view={{ kind: 'marketplace' }}
          onNavigate={onNavigate}
          localRevisionKey={1}
        />
      )
    )
    expect(list).toHaveBeenLastCalledWith({ snapshotId: marketplaceCatalog.snapshotId })
    expect(container.querySelectorAll('article')).toHaveLength(40)
    expect(container.querySelector('[data-skill-id="skill-0"]')?.textContent).toContain('Installed')
  })

  it('reconciles deletion in the retained Installed catalog without resetting browsing', async () => {
    useSettingsStore.setState({ skills: [installedSkill] })
    list
      .mockResolvedValueOnce({
        ok: true,
        value: {
          ...marketplaceCatalog,
          entries,
          installations: { 'skill-0': installedDetail.installation }
        }
      })
      .mockResolvedValueOnce({
        ok: true,
        value: { ...marketplaceCatalog, entries, installations: {} }
      })
    await act(async () =>
      root.render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    )
    await click('Load more')
    expect(container.querySelector('[data-skill-id="skill-0"]')?.textContent).toContain('Installed')
    await act(async () => useSettingsStore.setState({ skills: [] }))
    expect(list).toHaveBeenLastCalledWith({ snapshotId: marketplaceCatalog.snapshotId })
    expect(container.querySelectorAll('article')).toHaveLength(40)
    expect(container.querySelector('[data-skill-id="skill-0"]')?.textContent).not.toContain(
      'Installed'
    )
    expect(container.querySelector('[data-skill-id="skill-0"]')?.textContent).toContain('Install')
  })

  it('installs directly from a card without navigating and retains its details action', async () => {
    list.mockResolvedValue({
      ok: true,
      value: { ...marketplaceCatalog, entries, installations: {} }
    })
    let complete!: (result: unknown) => void
    install.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve
        })
    )
    const navigate = vi.fn()
    await act(async () =>
      root.render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={navigate} />)
    )
    const card = container.querySelector('article')!
    const action = card.querySelector<HTMLButtonElement>('.skill-marketplace-install-action')!
    await act(async () => {
      action.click()
      action.click()
    })
    expect(install).toHaveBeenCalledExactlyOnceWith({
      id: entries[0].id,
      snapshotId: marketplaceCatalog.snapshotId,
      expectedVersion: null
    })
    expect(navigate).not.toHaveBeenCalled()
    expect(action.disabled).toBe(true)
    expect(action.textContent).toBe('Installing…')
    await act(async () =>
      complete({
        ok: true,
        value: { id: 'imported-skill-0', status: 'imported', version: '1.0.0' }
      })
    )
    expect(action.textContent).toBe('Installed')
    expect(action.disabled).toBe(false)
    expect(container.querySelector('article')).toBe(card)
    expect(list).toHaveBeenCalledTimes(1)
    await click('View details', card)
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'marketplace-detail', id: entries[0].id })
    )
  })

  it('opens details when installation state is unavailable and deduplicates its pending action', async () => {
    let complete!: (result: unknown) => void
    install.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve
        })
    )
    const navigate = vi.fn()
    await act(async () =>
      root.render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={navigate} />)
    )
    const card = container.querySelector('article')!
    expect(card.querySelector('.skill-marketplace-install-action')).toBeNull()
    await click('View details', card)
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'marketplace-detail', id: entries[0].id })
    )
    expect(install).not.toHaveBeenCalled()
    const view = navigate.mock.lastCall![0]
    await act(async () => root.render(<SkillMarketplace view={view} onNavigate={navigate} />))
    const action = container.querySelector<HTMLButtonElement>('.skill-marketplace-install-action')!
    await act(async () => {
      action.click()
      action.click()
    })
    expect(install).toHaveBeenCalledExactlyOnceWith({
      id: entries[0].id,
      snapshotId: marketplaceCatalog.snapshotId,
      expectedVersion: null
    })
    expect(action.disabled).toBe(true)
    expect(action.textContent).toBe('Installing…')
    await act(async () =>
      complete({
        ok: true,
        value: { id: 'imported-skill-0', status: 'imported', version: '1.0.0' }
      })
    )
    expect(container.textContent).toContain('Installed version: 1.0.0')
    expect(list).toHaveBeenCalledTimes(1)
  })

  it.each(['not-installed', 'installed'] as const)(
    'keeps prerelease cards and details read-only when %s',
    async (kind) => {
      const entry = { ...marketplaceEntry, version: '2.0.0-rc.1' }
      const installation =
        kind === 'installed' ? { kind, version: '1.0.0', canUpdate: false } : { kind }
      list.mockResolvedValue({
        ok: true,
        value: {
          ...marketplaceCatalog,
          entries: [entry],
          installations: { [entry.id]: installation }
        }
      })
      detail.mockResolvedValue({ ok: true, value: { ...marketplaceDetail, entry, installation } })
      await act(async () =>
        root.render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
      )
      const card = container.querySelector('article')!
      expect(card.textContent).toContain(entry.displayName)
      expect(card.textContent).toContain('Unavailable')
      expect(card.querySelector('.skill-marketplace-install-action')).toBeNull()
      await act(async () =>
        root.render(<SkillMarketplace view={detailView} onNavigate={vi.fn()} />)
      )
      expect(container.textContent).toContain('Only stable releases can be installed.')
      expect(container.querySelector('.skill-marketplace-install-action')).toBeNull()
      expect(install).not.toHaveBeenCalled()
    }
  )

  it('excludes prereleases from batch counts and select-all while allowing stable build metadata', async () => {
    const batchEntries = entries.slice(0, 3).map((entry, index) => ({
      ...entry,
      version: ['1.0.0-beta.1', '2.0.0-rc.1', '1.0.0+build-1'][index]
    }))
    list.mockResolvedValue({
      ok: true,
      value: {
        ...marketplaceCatalog,
        entries: batchEntries,
        installations: { 'skill-1': { kind: 'installed', version: '1.0.0', canUpdate: false } }
      }
    })
    await act(async () =>
      root.render(<SkillMarketplace view={{ kind: 'marketplace-batch' }} onNavigate={vi.fn()} />)
    )
    expect(container.querySelectorAll('article')).toHaveLength(1)
    expect(container.querySelector('[data-skill-id="skill-2"]')).not.toBeNull()
    await click('Select all filtered results (1)')
    await click('Install…')
    expect(container.textContent).toContain('Review selection / 1')
    expect(container.textContent).toContain('skill-2: 1.0.0+build-1')
    expect(window.api.settings.startSkillMarketplaceBatch).not.toHaveBeenCalled()
  })
  it('shows expired verified cards immediately while revalidating in the background', async () => {
    let complete!: (result: unknown) => void
    list
      .mockResolvedValueOnce({
        ok: true,
        value: { ...marketplaceCatalog, entries, revalidate: true }
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = resolve
          })
      )
    await act(async () =>
      root.render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    )
    const card = container.querySelector('article')
    expect(card).not.toBeNull()
    expect(list.mock.calls.map(([request]) => request)).toEqual([undefined, { forceRefresh: true }])
    expect(container.querySelector('[data-slot="skill-marketplace-loading"]')).toBeNull()
    expect(container.textContent).not.toContain(
      'Could not refresh Marketplace. Showing the last available data.'
    )
    await act(async () => complete({ ok: true, value: { ...marketplaceCatalog, entries } }))
    expect(container.querySelector('article')).toBe(card)
  })

  it('keeps stale verified cards with a notice after failed revalidation and clears it after retry', async () => {
    const stale = { ok: true, value: { ...marketplaceCatalog, entries, revalidate: true } }
    list.mockResolvedValueOnce(stale).mockResolvedValueOnce(stale)
    await act(async () =>
      root.render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    )
    const card = container.querySelector('article')
    expect(card).not.toBeNull()
    expect(container.textContent).toContain(
      'Could not refresh Marketplace. Showing the last available data.'
    )
    expect(list).toHaveBeenCalledTimes(2)
    await click('Refresh')
    expect(container.querySelector('article')).toBe(card)
    expect(container.textContent).not.toContain(
      'Could not refresh Marketplace. Showing the last available data.'
    )
  })

  it('keeps cards after a failed manual refresh without immediately repeating discovery', async () => {
    await act(async () =>
      root.render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    )
    const card = container.querySelector('article')
    list.mockResolvedValueOnce({
      ok: true,
      value: { ...marketplaceCatalog, entries, revalidate: true }
    })
    await click('Refresh')
    expect(container.querySelector('article')).toBe(card)
    expect(container.textContent).toContain(
      'Could not refresh Marketplace. Showing the last available data.'
    )
    expect(list.mock.calls.map(([request]) => request)).toEqual([undefined, { forceRefresh: true }])
  })

  it('reconciles a completed batch from local state without remote discovery or replaying old job results', async () => {
    list
      .mockResolvedValueOnce({
        ok: true,
        value: { ...marketplaceCatalog, entries: [entries[0]], installations: {} }
      })
      .mockResolvedValueOnce({
        ok: true,
        value: { ...marketplaceCatalog, entries: [entries[0]], installations: {} }
      })
    vi.mocked(window.api.settings.getSkillMarketplaceBatch).mockResolvedValue({
      id: 'old-batch',
      snapshotId: marketplaceCatalog.snapshotId,
      status: 'completed',
      items: [{ id: entries[0].id, version: '1.0.0', expectedVersion: null, status: 'succeeded' }]
    })
    await act(async () =>
      root.render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    )
    expect(list.mock.calls.map(([request]) => request)).toEqual([
      undefined,
      { snapshotId: marketplaceCatalog.snapshotId }
    ])
    // The skill was removed after the old job finished: never replay its succeeded result.
    expect(container.querySelector('article')?.textContent).toContain('View details')
    expect(container.querySelector('article')?.textContent).not.toContain('Installed')
  })

  it('re-projects a pending detail after batch completion reconciles local installations', async () => {
    let complete!: (result: unknown) => void
    detail.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve
        })
    )
    list.mockResolvedValue({
      ok: true,
      value: {
        ...marketplaceCatalog,
        installations: { [marketplaceEntry.id]: installedDetail.installation }
      }
    })
    vi.mocked(window.api.settings.getSkillMarketplaceBatch).mockResolvedValue({
      id: 'completed-batch',
      snapshotId: marketplaceCatalog.snapshotId,
      status: 'completed',
      items: [
        { id: marketplaceEntry.id, version: '1.0.0', expectedVersion: null, status: 'succeeded' }
      ]
    })
    await act(async () => root.render(<SkillMarketplace view={detailView} onNavigate={vi.fn()} />))
    expect(list).toHaveBeenCalledWith({ snapshotId: marketplaceCatalog.snapshotId })
    await act(async () =>
      complete({
        ok: true,
        value: { ...marketplaceDetail, installation: { kind: 'not-installed' } }
      })
    )
    expect(detail).toHaveBeenCalledTimes(1)
    expect(list).toHaveBeenLastCalledWith({ snapshotId: marketplaceCatalog.snapshotId })
    expect(container.textContent).toContain('Installed version: 1.0.0')
    expect(
      [...container.querySelectorAll('button')].some((button) => button.textContent === 'Install')
    ).toBe(false)
  })

  it('re-projects local state when an installation settles during a remote refresh', async () => {
    const initial = {
      ok: true,
      value: { ...marketplaceCatalog, entries: [entries[0]], installations: {} }
    }
    let complete!: (result: unknown) => void
    list
      .mockResolvedValueOnce(initial)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = resolve
          })
      )
      .mockResolvedValueOnce({
        ok: true,
        value: {
          ...initial.value,
          installations: {
            [entries[0].id]: {
              kind: 'installed',
              version: '1.0.0',
              canUpdate: true,
              localSkillId: installedSkill.id
            }
          }
        }
      })
    install.mockResolvedValue({
      ok: true,
      value: { id: installedSkill.id, status: 'imported', version: '1.0.0' }
    })
    await act(async () =>
      root.render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    )
    await click('Refresh')
    await act(async () =>
      root.render(
        <SkillMarketplace view={{ ...detailView, id: entries[0].id }} onNavigate={vi.fn()} />
      )
    )
    await click('Install')
    expect(container.textContent).toContain('Installed version: 1.0.0')
    await act(async () =>
      complete({
        ...initial,
        value: { ...initial.value, entries: [{ ...entries[0], version: '2.0.0' }] }
      })
    )
    expect(list).toHaveBeenLastCalledWith({ snapshotId: marketplaceCatalog.snapshotId })
    await act(async () =>
      root.render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    )
    expect(container.querySelector('article')?.textContent).toContain('Update available')
    expect(container.querySelector('article')?.textContent).not.toContain('Installed')
  })
  it('keeps a failed first installation inside the detail and retries without a dialog', async () => {
    list.mockResolvedValueOnce({
      ok: true,
      value: { ...marketplaceCatalog, entries: [entries[0]], installations: {} }
    })
    install
      .mockResolvedValueOnce({ ok: false, error: 'network' })
      .mockResolvedValueOnce({ ok: false, error: 'integrity' })
    await act(async () => root.render(<SkillMarketplace view={detailView} onNavigate={vi.fn()} />))
    const card = container
    await click('Install', card)
    expect(card.textContent).toContain('Skill installation failed')
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    await click('Retry', card)
    expect(install).toHaveBeenCalledTimes(2)
    expect(card.textContent).toContain('integrity')
    expect(
      [...card.querySelectorAll('button')].some((button) => button.textContent === 'Refresh')
    ).toBe(true)
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
  })

  it('enters batch mode explicitly and restores browsing filters, loaded cards and scroll on exit', async () => {
    list.mockResolvedValue({
      ok: true,
      value: { ...marketplaceCatalog, entries, installations: {} }
    })
    container.dataset.slot = 'settings-content-scroll'
    const onNavigate = vi.fn()
    const render = async (view: SkillMarketplaceView): Promise<void> => {
      await act(async () => root.render(<SkillMarketplace view={view} onNavigate={onNavigate} />))
    }
    await render({ kind: 'marketplace' })
    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(0)
    expect(container.textContent).not.toContain('Install selected')
    expect(container.querySelector('article button')?.textContent).toContain('Skill')
    await clickCategoryChip('Academic writing')
    await click('Load more')
    container.scrollTop = 840
    container.dispatchEvent(new Event('scroll'))
    expect(container.querySelector('[aria-label="More actions"]')).toBeNull()
    await click('Select multiple')
    expect(onNavigate).toHaveBeenLastCalledWith({ kind: 'marketplace-batch' })
    await render({ kind: 'marketplace-batch' })
    expect(container.scrollTop).toBe(0)
    const header = container.querySelector('[data-slot="resource-catalog-header"]')!
    expect(header.querySelector('h2')?.textContent).toBe('Skills')
    expect(header.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
      'Marketplace'
    )
    expect(header.querySelector('[aria-label="Search skills"]')).not.toBeNull()
    expect(header.querySelector('[data-slot="skill-marketplace-selection"]')).not.toBeNull()
    expect(container.querySelector('.skill-marketplace-batch-scroll')).toBeNull()
    expect(
      [...container.querySelectorAll('h2')].some((node) => node.textContent === 'Batch manage')
    ).toBe(false)
    expect(
      [...header.querySelectorAll('[data-slot="resource-filter-label"]')].map(
        (node) => node.textContent
      )
    ).toEqual(['Category', 'Sort by'])
    const modeButtons = container.querySelectorAll('[aria-label="Batch operation"] [role="radio"]')
    expect(modeButtons).toHaveLength(2)
    for (const button of modeButtons) {
      expect(button.classList.contains('min-h-7')).toBe(true)
      expect(button.classList.contains('min-h-9')).toBe(false)
    }
    expect(container.querySelectorAll('article input[type="checkbox"]')).toHaveLength(40)
    expect(container.querySelector('.skill-marketplace-card-controls')).toBeNull()
    await click('Select all filtered results (40)')
    expect(container.textContent).toContain('40 selected')
    const input = container.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        input,
        'Skill 00'
      )
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelectorAll('article')).toHaveLength(1)
    expect(container.querySelector('[data-slot="skill-marketplace-batch-feedback"]')).toBeNull()
    await click('Select all filtered results (1)')
    await click('Install…')
    expect(document.querySelector('[data-testid="skill-marketplace-batch-confirm"]')).not.toBeNull()
    // Shared Settings history can leave the view while an unsubmitted draft is open.
    await render({ kind: 'marketplace' })
    expect(document.querySelector('[data-testid="skill-marketplace-batch-confirm"]')).toBeNull()
    expect(container.querySelector<HTMLInputElement>('input')?.value).toBe('')
    expect(container.querySelectorAll('article')).toHaveLength(40)
    expect(container.scrollTop).toBe(840)
    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(0)
    expect(container.querySelector('article button')?.textContent).toContain('Skill')
    await render({ kind: 'marketplace-batch' })
    expect(container.querySelector('[data-slot="skill-marketplace-batch-feedback"]')).toBeNull()
    expect(container.querySelectorAll('input[type="checkbox"]:checked')).toHaveLength(0)
    await click('Exit selection')
    expect(onNavigate).toHaveBeenLastCalledWith({ kind: 'marketplace' })
    expect(window.api.settings.startSkillMarketplaceBatch).not.toHaveBeenCalled()
    expect(window.api.settings.stopSkillMarketplaceBatch).not.toHaveBeenCalled()
  })
  it('selects eligible filtered entries beyond Load more and freezes a single confirmation', async () => {
    list.mockResolvedValueOnce({
      ok: true,
      value: {
        ...marketplaceCatalog,
        entries,
        installations: {
          'skill-0': { kind: 'installed', version: '1.0.0', canUpdate: false },
          'skill-1': { kind: 'installed', version: '0.9.0', canUpdate: true },
          'skill-2': { kind: 'conflict' }
        }
      }
    })
    await act(async () =>
      root.render(<SkillMarketplace view={{ kind: 'marketplace-batch' }} onNavigate={vi.fn()} />)
    )
    expect(container.querySelectorAll('article')).toHaveLength(36)
    expect(container.querySelectorAll('input[type="checkbox"]:disabled')).toHaveLength(0)
    expect(container.querySelector('[data-skill-id="skill-0"]')).toBeNull()
    expect(container.querySelector('[data-skill-id="skill-1"]')).toBeNull()
    expect(container.querySelector('[data-skill-id="skill-2"]')).toBeNull()
    expect(container.querySelector('[aria-label="Installation status"]')).toBeNull()
    await click('Select all filtered results (37)')
    await click('Install…')
    expect(window.api.settings.startSkillMarketplaceBatch).not.toHaveBeenCalled()
    let dialog = document.querySelector('[data-testid="skill-marketplace-batch-confirm"]')!
    expect(dialog.querySelector('h4')?.textContent).toBe('Review selection / 37')
    expect(dialog.querySelectorAll(':scope > p')).toHaveLength(0)
    const details = dialog.querySelector('details')!
    expect(details.open).toBe(false)
    expect(details.querySelector('summary')?.textContent).toBe('Details')
    expect(details.textContent).toContain('Bundled scripts are not run during installation.')
    expect(details.textContent).toContain('Quitting the app stops the queue.')
    await act(async () => details.querySelector('summary')!.click())
    expect(details.open).toBe(true)
    expect(dialog.textContent).toContain('skill-39: 1.0.0')
    await click('Cancel', dialog)
    expect(window.api.settings.startSkillMarketplaceBatch).not.toHaveBeenCalled()
    await click('Install…')
    dialog = document.querySelector('[data-testid="skill-marketplace-batch-confirm"]')!
    vi.mocked(window.api.settings.startSkillMarketplaceBatch).mockImplementationOnce(
      async (request) => ({
        ok: true,
        value: {
          ...request,
          id: 'batch',
          status: 'running',
          items: request.items.map((item) => ({ ...item, status: 'queued' }))
        }
      })
    )
    await click('Install selected', dialog)
    expect(window.api.settings.startSkillMarketplaceBatch).toHaveBeenCalledExactlyOnceWith({
      snapshotId: marketplaceCatalog.snapshotId,
      items: entries.slice(3).map(({ id, version }) => ({ id, version, expectedVersion: null }))
    })
    expect(install).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Batch installation')
    expect(container.querySelectorAll('article input[type="checkbox"]:disabled')).toHaveLength(36)
    expect(
      [...container.querySelectorAll('article button')].filter(
        (button) => button.textContent === 'Install'
      )
    ).toHaveLength(0)
  })
  it.each(['install', 'update'] as const)(
    'selects whole cards in batch %s mode and restores details on exit',
    async (mode) => {
      list.mockResolvedValue({
        ok: true,
        value: {
          ...marketplaceCatalog,
          entries: entries.slice(0, 3),
          installations: {
            'skill-1': { kind: 'installed', version: '0.9.0', canUpdate: true },
            'skill-2': { kind: 'conflict' }
          }
        }
      })
      const onNavigate = vi.fn()
      await act(async () =>
        root.render(
          <SkillMarketplace view={{ kind: 'marketplace-batch' }} onNavigate={onNavigate} />
        )
      )
      if (mode === 'update') await click('Updates1')
      const id = mode === 'update' ? 'skill-1' : 'skill-0'
      const card = container.querySelector<HTMLElement>(`[data-skill-id="${id}"]`)!
      const checkbox = card.querySelector<HTMLInputElement>('input[type="checkbox"]')!
      expect(card.querySelector('[inert]')).not.toBeNull()
      expect(card.textContent).not.toContain('View details')
      await act(async () => checkbox.closest('label')!.click())
      expect(checkbox.checked).toBe(true)
      expect(card.dataset.selected).toBe('true')
      const footer = card.querySelector('[data-slot="resource-card-footer"]')
      if (mode === 'install') expect(footer).toBeNull()
      else expect(footer?.textContent).toContain('Update available')
      await act(async () => checkbox.closest('label')!.click())
      expect(checkbox.checked).toBe(false)
      expect(onNavigate).not.toHaveBeenCalled()
      expect(detail).not.toHaveBeenCalled()
      expect(container.querySelector('[data-skill-id="skill-2"]')).toBeNull()
      await act(async () =>
        root.render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={onNavigate} />)
      )
      const browseCard = container.querySelector<HTMLElement>(`[data-skill-id="${id}"]`)!
      expect(browseCard.querySelector('[inert]')).toBeNull()
      expect(browseCard.querySelector('input[type="checkbox"]')).toBeNull()
      await click('View details', browseCard)
      expect(onNavigate).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ kind: 'marketplace-detail', id })
      )
    }
  )
  it('confirms updates separately with the expected installed version and target version', async () => {
    list.mockResolvedValueOnce({
      ok: true,
      value: {
        ...marketplaceCatalog,
        entries,
        installations: {
          'skill-0': { kind: 'installed', version: '1.0.0', canUpdate: false },
          'skill-1': { kind: 'installed', version: '0.9.0', canUpdate: true },
          'skill-2': { kind: 'conflict' }
        }
      }
    })
    await act(async () =>
      root.render(<SkillMarketplace view={{ kind: 'marketplace-batch' }} onNavigate={vi.fn()} />)
    )
    await click('Updates1', container.querySelector('[data-slot="skill-marketplace-selection"]')!)
    await click('Select all filtered results (1)')
    await click('Update…')
    const dialog = document.querySelector('[data-testid="skill-marketplace-batch-confirm"]')!
    expect(dialog.textContent).toContain('skill-1: 0.9.0 → 1.0.0')
    expect(dialog.textContent).not.toContain('skill-0:')
    vi.mocked(window.api.settings.startSkillMarketplaceBatch).mockResolvedValueOnce({
      ok: false,
      error: 'snapshot-unavailable'
    })
    await click('Update selected', dialog)
    expect(window.api.settings.startSkillMarketplaceBatch).toHaveBeenCalledWith({
      snapshotId: marketplaceCatalog.snapshotId,
      items: [{ id: 'skill-1', version: '1.0.0', expectedVersion: '0.9.0' }]
    })
    expect(container.textContent).toContain('snapshot-unavailable')
    expect(container.textContent).toContain('1 selected')
  })
  it('separates selection from modes and preserves it only across sorting and loading more', async () => {
    list.mockResolvedValue({
      ok: true,
      value: { ...marketplaceCatalog, entries, installations: {} }
    })
    await act(async () =>
      root.render(<SkillMarketplace view={{ kind: 'marketplace-batch' }} onNavigate={vi.fn()} />)
    )
    const all = (): HTMLInputElement =>
      container.querySelector('[data-slot="skill-marketplace-selection"] input')!
    const card = (id: string): HTMLInputElement =>
      container.querySelector(`[data-skill-id="${id}"] input`)!
    expect(container.querySelector('[data-slot="skill-marketplace-batch-feedback"]')).toBeNull()
    expect(all().checked).toBe(false)
    await act(async () => card('skill-0').click())
    expect(all().indeterminate).toBe(true)
    expect(
      container.querySelector('[data-slot="skill-marketplace-selection"]')?.textContent
    ).toContain('1 selected')
    expect(
      container.querySelector('[data-skill-id="skill-0"]')?.getAttribute('data-selected')
    ).toBe('true')
    await select('Sort by', 'Catalog order')
    expect(card('skill-0').checked).toBe(true)
    await click('Load more')
    expect(card('skill-0').checked).toBe(true)
    expect(document.activeElement).toBe(card('skill-36'))
    await click('Select all filtered results (40)')
    expect(all().checked).toBe(true)
    expect(all().indeterminate).toBe(false)
    await act(async () => card('skill-0').click())
    expect(all().indeterminate).toBe(true)
    await click('Clear selection')
    expect(document.activeElement).toBe(all())
    expect(container.querySelector('[data-slot="skill-marketplace-batch-feedback"]')).toBeNull()
    await click('Select all filtered results (40)')
    await select('Category', 'Academic writing')
    expect(all().checked).toBe(false)
    expect(container.querySelector('[data-slot="skill-marketplace-batch-feedback"]')).toBeNull()
    expect(list).toHaveBeenCalledTimes(1)
  })
  it('locks filters during an inline review and restores action focus on cancel', async () => {
    list.mockResolvedValue({
      ok: true,
      value: { ...marketplaceCatalog, entries, installations: {} }
    })
    await act(async () =>
      root.render(<SkillMarketplace view={{ kind: 'marketplace-batch' }} onNavigate={vi.fn()} />)
    )
    await click('Select all filtered results (40)')
    await click('Install…')
    const review = container.querySelector('[data-testid="skill-marketplace-batch-confirm"]')!
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    expect(document.activeElement).toBe(review.querySelector('h4'))
    expect(container.querySelector<HTMLInputElement>('input[type="search"]')?.disabled).toBe(true)
    expect(container.querySelector<HTMLButtonElement>('[aria-label="Refresh"]')?.disabled).toBe(
      true
    )
    expect(container.querySelector('[aria-label="Refresh"] .animate-spin')).toBeNull()
    expect(container.querySelector('fieldset')?.disabled).toBe(true)
    expect(container.querySelectorAll('article input:disabled')).toHaveLength(36)
    const lockedCard = container.querySelector<HTMLInputElement>('article input')!
    await act(async () => lockedCard.closest('label')!.click())
    expect(lockedCard.checked).toBe(true)
    await act(async () =>
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })
      )
    )
    expect(container.querySelector('[data-testid="skill-marketplace-batch-confirm"]')).toBeNull()
    expect(document.activeElement?.textContent).toBe('Install…')
    expect(container.querySelector<HTMLInputElement>('input[type="search"]')?.disabled).toBe(false)
    expect(window.api.settings.startSkillMarketplaceBatch).not.toHaveBeenCalled()
    await click('Updates0')
    expect(container.querySelectorAll('article')).toHaveLength(0)
    expect(container.querySelector('[data-slot="skill-marketplace-batch-feedback"]')).toBeNull()
    expect(container.textContent).toContain('No skills match your search.')
  })
  it.each([false, true])(
    'confirms uninstall and returns to install after success (card=%s)',
    async (compact) => {
      useSettingsStore.setState({ skills: [installedSkill] })
      detail.mockResolvedValueOnce({ ok: true, value: installedDetail })
      list.mockResolvedValue({
        ok: true,
        value: {
          ...marketplaceCatalog,
          entries: [marketplaceEntry],
          installations: { [marketplaceEntry.id]: installedDetail.installation }
        }
      })
      const onNavigate = vi.fn()
      await act(async () =>
        root.render(
          <SkillMarketplace
            view={compact ? { kind: 'marketplace' } : detailView}
            onNavigate={onNavigate}
          />
        )
      )
      if (!compact)
        expect(
          container
            .querySelector('details[data-slot="skill-marketplace-sources"]')
            ?.hasAttribute('open')
        ).toBe(false)
      const action = container.querySelector('.skill-marketplace-install-action')!
      const label = action.querySelector('.resource-installed-action-label')
      expect(label?.getAttribute('data-installed-label')).toBe('Installed')
      expect(label?.getAttribute('data-uninstall-label')).toBe('Uninstall')
      expect(action.textContent).toBe('Installed')
      await pointer(action, 'pointerover')
      expect(action.querySelector('.resource-installed-action-label')).toBe(label)
      expect(action.textContent).toBe('Uninstall')
      await pointer(action, 'pointerout')
      expect(action.textContent).toBe('Installed')
      await pointer(action, 'pointerover')
      await click('Uninstall')
      expect(remove).not.toHaveBeenCalled()
      await click('Cancel', document.querySelector('[role="alertdialog"]')!)
      expect(remove).not.toHaveBeenCalled()
      await pointer(action, 'pointerover')
      await click('Uninstall')
      let finish!: (value: SkillView[]) => void
      remove.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
      const dialog = document.querySelector('[role="alertdialog"]')!
      await click('Uninstall', dialog)
      expect(remove).toHaveBeenCalledExactlyOnceWith({ id: installedSkill.id })
      expect([...dialog.querySelectorAll('button')].every((button) => button.disabled)).toBe(true)
      expect(container.textContent).not.toContain('Installing…')
      list.mockResolvedValue({
        ok: true,
        value: { ...marketplaceCatalog, entries: [marketplaceEntry], installations: {} }
      })
      await act(async () => finish([]))
      expect(useSettingsStore.getState().skills).toEqual([])
      await vi.waitFor(() => expect(document.activeElement?.textContent).toBe('Install'))
      expect(detail).toHaveBeenCalledTimes(compact ? 0 : 1)
      expect(onNavigate).not.toHaveBeenCalled()
      expect(list).toHaveBeenLastCalledWith({ snapshotId: marketplaceCatalog.snapshotId })
      expect(container.textContent).not.toContain('Installed version:')
      expect(
        [...container.querySelectorAll('button')].some((button) => button.textContent === 'Install')
      ).toBe(true)
    }
  )
  it('preserves a protected installation and displays the deletion guard reason', async () => {
    useSettingsStore.setState({ skills: [installedSkill] })
    detail.mockResolvedValueOnce({ ok: true, value: installedDetail })
    remove.mockRejectedValueOnce(
      new Error('Used by Reviewer. Remove this Skill from that Specialist before deleting it.')
    )
    await act(async () => root.render(<SkillMarketplace view={detailView} onNavigate={vi.fn()} />))
    await pointer(container.querySelector('.skill-marketplace-install-action')!, 'pointerover')
    await click('Uninstall')
    await click('Uninstall', document.querySelector('[role="alertdialog"]')!)
    expect(container.textContent).toContain('Used by Reviewer.')
    expect(container.textContent).toContain('Installed version: 1.0.0')
    expect(useSettingsStore.getState().skills).toEqual([installedSkill])
  })
  it.each([false, true])(
    'keeps the primary action stable while enablement is pending (update=%s)',
    async (canUpdate) => {
      useSettingsStore.setState({ skills: [installedSkill] })
      detail.mockResolvedValueOnce({
        ok: true,
        value: { ...installedDetail, installation: { ...installedDetail.installation, canUpdate } }
      })
      let finish!: (value: SkillView[]) => void
      toggle.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
      await act(async () =>
        root.render(<SkillMarketplace view={detailView} onNavigate={vi.fn()} />)
      )
      const primary = container.querySelector<HTMLButtonElement>(
        '.skill-marketplace-install-action'
      )!
      const enableSwitch = container.querySelector<HTMLButtonElement>('[role="switch"]')!
      const content = primary.innerHTML
      const installedStyle = primary.dataset.installed
      await act(async () => enableSwitch.click())
      expect(primary.textContent).toBe(canUpdate ? 'Update' : 'Installed')
      expect(primary.innerHTML).toBe(content)
      expect(primary.dataset.installed).toBe(installedStyle)
      expect(primary.disabled).toBe(false)
      expect(primary.getAttribute('aria-disabled')).toBe('true')
      expect(enableSwitch.disabled).toBe(true)
      expect(enableSwitch.getAttribute('aria-busy')).toBe('true')
      await act(async () => {
        primary.click()
        enableSwitch.click()
      })
      expect(toggle).toHaveBeenCalledTimes(1)
      expect(remove).not.toHaveBeenCalled()
      expect(install).not.toHaveBeenCalled()
      expect(document.querySelector('[role="alertdialog"]')).toBeNull()
      await act(async () => finish([{ ...installedSkill, enabled: false }]))
      expect(primary.innerHTML).toBe(content)
      expect(primary.dataset.installed).toBe(installedStyle)
      expect(enableSwitch.getAttribute('aria-checked')).toBe('false')
      expect(enableSwitch.disabled).toBe(false)
      expect(list).toHaveBeenCalledTimes(1)
      expect(detail).toHaveBeenCalledTimes(1)
    }
  )
  it('reuses enablement commands and restores the toggle when the command fails', async () => {
    useSettingsStore.setState({ skills: [installedSkill] })
    detail.mockResolvedValueOnce({ ok: true, value: installedDetail })
    toggle.mockRejectedValueOnce(new Error('Cannot change enablement'))
    await act(async () => root.render(<SkillMarketplace view={detailView} onNavigate={vi.fn()} />))
    const actions = container.querySelector('[data-slot="resource-detail-actions"]')!
    expect(actions).not.toBeNull()
    expect(actions.closest('details')).toBeNull()
    expect(actions.querySelector('.skill-marketplace-install-action')?.textContent).toBe(
      'Installed'
    )
    expect(actions.textContent).not.toContain('Uninstall')
    const enableSwitch = actions.querySelector<HTMLButtonElement>('[role="switch"]')!
    expect(
      [...actions.querySelectorAll('button')].map(
        (button) => button.getAttribute('aria-label') ?? button.textContent
      )
    ).toEqual(['Enable', 'Installed'])
    expect(enableSwitch.getAttribute('aria-checked')).toBe('true')
    expect(
      [...container.querySelectorAll('summary')].some((summary) => summary.textContent === 'Manage')
    ).toBe(false)
    await act(async () => enableSwitch.click())
    expect(toggle).toHaveBeenCalledWith({ id: installedSkill.id, enabled: false })
    expect(container.textContent).toContain('Cannot change enablement')
    expect(useSettingsStore.getState().skills[0].enabled).toBe(true)
    expect(enableSwitch.getAttribute('aria-checked')).toBe('true')
    toggle.mockResolvedValueOnce([{ ...installedSkill, enabled: false }])
    await act(async () => enableSwitch.click())
    expect(useSettingsStore.getState().skills[0].enabled).toBe(false)
    expect(enableSwitch.getAttribute('aria-checked')).toBe('false')
    toggle.mockResolvedValueOnce([installedSkill])
    await act(async () => enableSwitch.click())
    expect(toggle).toHaveBeenLastCalledWith({ id: installedSkill.id, enabled: true })
    expect(enableSwitch.getAttribute('aria-checked')).toBe('true')
  })
  it('keeps enablement left and update last in the detail footer', async () => {
    useSettingsStore.setState({ skills: [installedSkill] })
    detail.mockResolvedValueOnce({
      ok: true,
      value: {
        ...installedDetail,
        installation: { ...installedDetail.installation, canUpdate: true }
      }
    })
    const footer = document.createElement('div')
    document.body.appendChild(footer)
    await act(async () =>
      root.render(
        <ResourceDetailActionsProvider value={{ container: footer, onClose: vi.fn() }}>
          <SkillMarketplace view={detailView} onNavigate={vi.fn()} />
        </ResourceDetailActionsProvider>
      )
    )
    // Root owns the scrolling body; the action target is separate from it.
    expect(
      container.querySelector(
        '[data-slot="skill-marketplace-detail"] [data-slot="resource-detail-actions"]'
      )
    ).toBeNull()

    const actions = footer.querySelector('[data-slot="resource-detail-actions"]')!
    expect(
      [...actions.querySelectorAll('button')].map(
        (button) => button.getAttribute('aria-label') ?? button.textContent
      )
    ).toEqual(['Enable', 'Close', 'Uninstall', 'Update'])
    const primary = actions.querySelector('.skill-marketplace-install-action')!
    await pointer(primary, 'pointerover')
    expect(primary.textContent).toBe('Update')
    expect(actions.querySelector('[role="switch"]')).not.toBeNull()
    expect(
      [...actions.querySelectorAll('button')].filter((button) => button.textContent === 'Uninstall')
    ).toHaveLength(1)
    footer.remove()
  })
  it('filters receipt-backed installations and updates without treating a conflict as installed', async () => {
    list.mockResolvedValueOnce({
      ok: true,
      value: {
        ...marketplaceCatalog,
        entries,
        installations: {
          'skill-0': { kind: 'installed', version: '1.0.0', canUpdate: false },
          'skill-1': { kind: 'installed', version: '0.9.0', canUpdate: true },
          'skill-2': { kind: 'conflict' }
        }
      }
    })
    await act(async () =>
      root.render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    )
    await select('Installation status', 'Installed')
    expect(container.querySelectorAll('article')).toHaveLength(2)
    await select('Installation status', 'Update available')
    expect(container.querySelectorAll('article')).toHaveLength(1)
    expect(container.querySelector('article')?.textContent).toContain('Skill 01')
    expect(container.querySelector('article')?.textContent).toContain('Update available')
    expect(container.querySelector('.skill-marketplace-install-action')?.textContent).toBe('Update')
    await select('Installation status', 'All')
    expect(container.querySelector('[data-skill-id="skill-0"]')?.textContent).toContain('Installed')
    expect(container.querySelector('[data-skill-id="skill-2"]')?.textContent).toContain(
      'Local conflict'
    )
    expect(install).not.toHaveBeenCalled()
  })

  it('requires confirmation, binds the old version, and prevents duplicate update submissions', async () => {
    detail.mockResolvedValueOnce({
      ok: true,
      value: {
        ...marketplaceDetail,
        entry: { ...marketplaceEntry, version: '1.1.0' },
        installation: { kind: 'installed', version: '1.0.0', canUpdate: true }
      }
    })
    let finish!: (value: unknown) => void
    install.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    await act(async () =>
      root.render(
        <SkillMarketplace
          view={{
            kind: 'marketplace-detail',
            id: marketplaceEntry.id,
            displayName: marketplaceEntry.displayName,
            snapshotId: marketplaceCatalog.snapshotId
          }}
          onNavigate={vi.fn()}
        />
      )
    )
    const update = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Update'
    )!
    await act(async () => update.click())
    expect(install).not.toHaveBeenCalled()
    const dialog = document.querySelector('[role="alertdialog"]')!
    expect(dialog.textContent).toContain('Update Skill from 1.0.0 to 1.1.0?')
    const confirm = [...dialog.querySelectorAll('button')].find(
      (button) => button.textContent === 'Update'
    )!
    await act(async () => {
      confirm.click()
      confirm.click()
    })
    expect(install).toHaveBeenCalledExactlyOnceWith({
      id: marketplaceEntry.id,
      snapshotId: marketplaceCatalog.snapshotId,
      expectedVersion: '1.0.0'
    })
    expect(confirm.disabled).toBe(true)
    await act(async () =>
      finish({
        ok: true,
        value: { id: 'imported-abstract-trimmer', status: 'updated', version: '1.1.0' }
      })
    )
    expect(container.textContent).toContain('Installed version: 1.1.0')
  })

  it('opens conflict details from the browse card without attempting installation', async () => {
    list.mockResolvedValueOnce({
      ok: true,
      value: {
        ...marketplaceCatalog,
        entries: [marketplaceEntry],
        installations: { [marketplaceEntry.id]: { kind: 'conflict' } }
      }
    })
    const onNavigate = vi.fn()
    await act(async () =>
      root.render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={onNavigate} />)
    )
    const card = container.querySelector('article')!
    expect(card.textContent).toContain('Local conflict')
    await click('View details', card)
    expect(onNavigate).toHaveBeenCalledWith(detailView)
    expect(install).not.toHaveBeenCalled()
  })

  it('reports a failed attempt when installation discovers a new conflict', async () => {
    detail.mockResolvedValueOnce({
      ok: true,
      value: { ...marketplaceDetail, installation: { kind: 'not-installed' } }
    })
    install.mockResolvedValueOnce({ ok: false, error: 'conflict' })
    await act(async () =>
      root.render(
        <SkillMarketplace view={detailView} onNavigate={vi.fn()} onManageLocal={vi.fn()} />
      )
    )
    await click('Install')
    expect(install).toHaveBeenCalledOnce()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Skill installation failed'
    )
    expect(container.textContent).not.toContain('Skill installation blocked')
    expect(
      [...container.querySelectorAll('button')].some((button) => button.textContent === 'Install')
    ).toBe(false)
  })

  it('does not report an installation failure before any installation attempt', async () => {
    detail.mockResolvedValueOnce({
      ok: true,
      value: { ...marketplaceDetail, installation: { kind: 'conflict' } }
    })
    await act(async () =>
      root.render(
        <SkillMarketplace view={detailView} onNavigate={vi.fn()} onManageLocal={vi.fn()} />
      )
    )
    expect(install).not.toHaveBeenCalled()
    expect(container.textContent).toContain('No files were replaced.')
    expect(container.textContent).not.toContain('Skill installation failed')
  })

  it('locates the exact conflicting Skill and requires a reviewed token before replacing it', async () => {
    const blocked = {
      ...marketplaceDetail,
      installation: { kind: 'conflict', reason: 'name-taken', localSkillId: 'personal-existing' }
    }
    const preview = {
      token: '11111111-1111-4111-8111-111111111111',
      localSkillId: 'personal-existing',
      displayName: 'Existing Skill',
      source: 'personal',
      installedVersion: '0.1.0',
      localChanges: 'unknown',
      mainEnabled: true,
      specialists: [{ id: 'research', name: 'Research Specialist' }],
      added: ['references/new.md'],
      modified: ['SKILL.md'],
      removed: ['old.txt'],
      differences: [
        {
          path: 'SKILL.md',
          patch: createTwoFilesPatch(
            'SKILL.md',
            'SKILL.md',
            'old instructions\n',
            'new instructions\n'
          )
        }
      ]
    }
    detail.mockImplementation(async (request) => ({
      ok: true,
      value: request.previewUpdate ? { ...blocked, updatePreview: preview } : blocked
    }))
    const onManageLocal = vi.fn()
    await act(async () =>
      root.render(
        <SkillMarketplace view={detailView} onNavigate={vi.fn()} onManageLocal={onManageLocal} />
      )
    )
    await click('View installed Skill')
    expect(onManageLocal).toHaveBeenCalledExactlyOnceWith('personal-existing')
    await click('Review Skill update')
    expect(install).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('Research Specialist')
    expect(document.body.textContent).toContain('Local changes cannot be determined.')
    await preloadSourceEditor()
    const diff = document.querySelector('details.group\\/diff')!
    await act(async () => {
      diff.setAttribute('open', '')
      fireEvent(diff, new Event('toggle'))
    })
    expect(document.querySelector('[data-diff-kind=added]')?.textContent).toContain(
      'new instructions'
    )
    expect(document.querySelector('[data-diff-kind=removed]')?.textContent).toContain(
      'old instructions'
    )
    await click('Cancel', document)
    expect(install).not.toHaveBeenCalled()
    await click('Review Skill update')
    install.mockResolvedValueOnce({ ok: false, error: 'conflict', reason: 'version-changed' })
    await click('Update existing Skill', document)
    expect(install).toHaveBeenCalledExactlyOnceWith({
      id: marketplaceEntry.id,
      snapshotId: marketplaceCatalog.snapshotId,
      expectedVersion: null,
      updateToken: preview.token
    })
    expect(
      document.querySelector<HTMLButtonElement>('[role="dialog"] button:last-child')?.disabled
    ).toBe(true)
    expect(document.body.textContent).toContain('Close this preview')
    await click('Cancel', document)
    expect(install).toHaveBeenCalledTimes(1)
  })

  it('does not offer an install action when the detail reports a local conflict', async () => {
    detail.mockResolvedValueOnce({
      ok: true,
      value: { ...marketplaceDetail, installation: { kind: 'conflict' } }
    })
    await act(async () =>
      root.render(
        <SkillMarketplace view={detailView} onNavigate={vi.fn()} onManageLocal={vi.fn()} />
      )
    )
    expect(install).not.toHaveBeenCalled()
    expect(
      [...container.querySelectorAll('button')].map((button) => button.textContent)
    ).not.toContain('Install')
  })

  it('opens local management and refreshes a blocked installation without installing', async () => {
    detail.mockResolvedValueOnce({
      ok: true,
      value: { ...marketplaceDetail, installation: { kind: 'conflict' } }
    })
    const onManageLocal = vi.fn()
    await act(async () =>
      root.render(
        <SkillMarketplace view={detailView} onNavigate={vi.fn()} onManageLocal={onManageLocal} />
      )
    )
    expect(container.textContent).toContain('Skill installation blocked')
    const diagnostics = [...container.querySelectorAll('details')].find(
      (node) => node.querySelector('summary')?.textContent === 'Details'
    )!
    expect(diagnostics.open).toBe(false)
    await click('Manage local skills')
    expect(onManageLocal).toHaveBeenCalledOnce()
    detail.mockResolvedValueOnce({
      ok: true,
      value: { ...marketplaceDetail, installation: { kind: 'not-installed' } }
    })
    await click('Refresh')
    expect(container.textContent).not.toContain('Skill installation blocked')
    expect(
      [...container.querySelectorAll('button')].some((button) => button.textContent === 'Install')
    ).toBe(true)
    expect(install).not.toHaveBeenCalled()
  })

  it('keeps conflicting local installations read-only', async () => {
    detail.mockResolvedValueOnce({
      ok: true,
      value: { ...marketplaceDetail, installation: { kind: 'conflict' } }
    })
    await act(async () =>
      root.render(
        <SkillMarketplace
          view={{
            kind: 'marketplace-detail',
            id: marketplaceEntry.id,
            displayName: marketplaceEntry.displayName,
            snapshotId: marketplaceCatalog.snapshotId
          }}
          onNavigate={vi.fn()}
        />
      )
    )
    expect(container.textContent).toContain('No files were replaced.')
    expect(
      [...container.querySelectorAll('button')].find((button) => button.textContent === 'Install')
        ?.disabled
    ).toBeUndefined()
    expect(install).not.toHaveBeenCalled()
  })
  it('shows loading, empty catalogs and retryable integrity failures without falling back to mock data', async () => {
    let finish!: (value: unknown) => void
    list.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    await act(async () =>
      root.render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    )
    expect(container.textContent).toContain('Loading…')
    expect(
      container.querySelector('[data-slot="skill-marketplace-loading"]')?.getAttribute('aria-busy')
    ).toBe('true')
    expect(container.querySelectorAll('article')).toHaveLength(0)
    await act(async () => finish({ ok: false, error: 'integrity' }))
    expect(container.textContent).toContain('Marketplace verification failed')
    expect(container.querySelectorAll('article')).toHaveLength(0)
    list.mockResolvedValueOnce({ ok: true, value: { ...marketplaceCatalog, entries: [] } })
    await act(async () =>
      [...container.querySelectorAll('button')]
        .find((button) => button.textContent === 'Retry')
        ?.click()
    )
    expect(container.textContent).toContain('Results: 0 / 0')
    expect(container.textContent).not.toContain('584')
  })

  it('discards late detail responses and recovers an expired snapshot through the catalog', async () => {
    let finish!: (value: unknown) => void
    detail.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const onNavigate = vi.fn()
    const render = async (id: string): Promise<void> => {
      await act(async () =>
        root.render(
          <SkillMarketplace
            view={{
              kind: 'marketplace-detail',
              id,
              displayName: id,
              snapshotId: marketplaceCatalog.snapshotId
            }}
            onNavigate={onNavigate}
          />
        )
      )
    }
    await render('skill-0')
    expect(container.textContent).toContain('Loading…')
    await render('skill-1')
    expect(container.querySelector('[data-slot="resource-detail-header"] h2')?.textContent).toBe(
      'Skill 01'
    )
    await act(async () => finish({ ok: true, value: { ...marketplaceDetail, entry: entries[0] } }))
    expect(container.querySelector('[data-slot="resource-detail-header"] h2')?.textContent).toBe(
      'Skill 01'
    )
    detail.mockResolvedValueOnce({ ok: false, error: 'snapshot-unavailable' })
    await render('expired')
    expect(container.textContent).toContain('Marketplace snapshot is no longer available')
    await act(async () =>
      [...container.querySelectorAll('button')]
        .find((button) => button.textContent === 'Back to Marketplace')
        ?.click()
    )
    expect(onNavigate).toHaveBeenCalledWith({ kind: 'marketplace' })
  })

  it('maps transport rejection to a retryable network error', async () => {
    list.mockRejectedValueOnce(new Error('RPC unavailable'))
    await act(async () =>
      root.render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    )
    expect(container.textContent).toContain('Unable to load Marketplace')
    expect(container.querySelectorAll('article')).toHaveLength(0)
  })

  it('searches IDs and filters by category without mutating the catalog', () => {
    const first = entries[0]
    const result = filterSkillMarketplace(
      entries,
      ` ${first.id.toUpperCase()} `,
      first.category,
      'name',
      'en'
    )
    expect(result).toEqual([first])
    expect(filterSkillMarketplace(entries, 'no-such-skill-xyz', 'all', 'name', 'en')).toEqual([])
    expect(filterSkillMarketplace(entries, '', 'all', 'manifest', 'en')[0]).toBe(first)
  })

  it.each(['NVIDIA-BioNeMo', 'google-deepmind', 'Yuan1z0825'])(
    'shows the upstream owner %s on cards when authors are absent',
    async (owner) => {
      const entry = {
        ...marketplaceEntry,
        authors: undefined,
        source: { ...marketplaceEntry.source, repository: `https://github.com/${owner}/skills` }
      }
      list.mockResolvedValue({ ok: true, value: { ...marketplaceCatalog, entries: [entry] } })
      await act(async () =>
        root.render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
      )
      const card = container.querySelector('[data-slot="skill-marketplace-card"]')!
      expect(card.querySelector(`[title="${owner}"]`)?.textContent).toBe(owner)
      expect(card.textContent).not.toContain('AIPOCH')
      expect(entry.authors).toBeUndefined()
    }
  )

  it('preserves declared authors while making their upstream organization searchable', async () => {
    const entry = {
      ...marketplaceEntry,
      authors: [{ name: 'Ada' }, { name: 'Grace' }],
      source: {
        ...marketplaceEntry.source,
        repository: 'https://github.com/NVIDIA-BioNeMo/skills'
      }
    }
    list.mockResolvedValue({ ok: true, value: { ...marketplaceCatalog, entries: [entry] } })
    await act(async () =>
      root.render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    )
    expect(container.querySelector('[title="Ada, Grace"]')?.textContent).toBe('Ada, Grace')
    for (const authors of [entry.authors, undefined, []]) {
      const candidate = { ...entry, authors }
      expect(filterSkillMarketplace([candidate], ' NVIDIA ', 'all', 'name', 'en')).toEqual([
        candidate
      ])
      expect(filterSkillMarketplace([candidate], 'AIPOCH', 'all', 'name', 'en')).toEqual([])
    }
    expect(filterSkillMarketplace([entry], 'Grace', 'all', 'name', 'en')).toEqual([entry])
    expect(filterSkillMarketplace([entry], 'NVIDIA', 'Other', 'name', 'en')).toEqual([])
  })

  it('labels missing-author detail attribution as upstream source, retaining the package publisher', async () => {
    const entry = {
      ...marketplaceEntry,
      authors: undefined,
      source: {
        ...marketplaceEntry.source,
        repository: 'https://github.com/NVIDIA-BioNeMo/skills'
      }
    }
    detail.mockResolvedValue({ ok: true, value: { ...marketplaceDetail, entry } })
    await act(async () => root.render(<SkillMarketplace view={detailView} onNavigate={vi.fn()} />))
    expect(container.textContent).toContain('Upstream source: NVIDIA-BioNeMo')
    expect(container.textContent).not.toContain('Author:')
    const publisher = [...container.querySelectorAll('dt')].find(
      (node) => node.textContent === 'Package publisher'
    )!
    expect(publisher.nextElementSibling?.textContent).toBe('AIPOCH')
  })

  it('appends cards and retains loaded results and scroll position across detail navigation', async () => {
    container.dataset.slot = 'settings-content-scroll'
    const onNavigate = vi.fn()
    const render = async (view: SkillMarketplaceView): Promise<void> => {
      await act(async () => root.render(<SkillMarketplace view={view} onNavigate={onNavigate} />))
    }
    await render({ kind: 'marketplace' })
    expect(container.querySelectorAll('[data-slot="skill-marketplace-card"]')).toHaveLength(36)
    expect(container.textContent).toContain('Results: 40 / 40')
    expect(container.textContent).not.toMatch(/preview|mock|584/i)
    expect(container.querySelector('[aria-label="Inclusion tier"]')).toBeNull()
    expect(container.textContent).not.toMatch(
      /mvp-candidate|sandbox-beta|catalog-candidate|restricted-index/
    )
    const next = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Load more'
    )!
    const loadMore = container.querySelector('[data-slot="skill-marketplace-load-more"]')!
    expect(loadMore.querySelectorAll(':scope > span[aria-hidden="true"]')).toHaveLength(2)
    expect(next.dataset.variant).toBe('secondary')
    expect(next.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
    expect(loadMore.querySelectorAll('button')).toHaveLength(1)
    const catalogCalls = list.mock.calls.length
    await act(async () => next.click())
    expect(list).toHaveBeenCalledTimes(catalogCalls)
    expect(container.querySelectorAll('[data-slot="skill-marketplace-card"]')).toHaveLength(40)
    expect(container.querySelector('[data-slot="skill-marketplace-load-more"]')).toBeNull()
    expect(container.textContent).not.toContain('Load more')
    expect(document.activeElement?.textContent).toBe('Skill 36')
    expect(container.textContent).not.toMatch(/Self-assessed|Previous page|Next page/)
    container.scrollTop = 840
    container.dispatchEvent(new Event('scroll'))
    const title = container.querySelector<HTMLButtonElement>(
      '[data-slot="skill-marketplace-card"] button'
    )!
    const titleText = title.textContent
    await act(async () => title.click())
    expect(onNavigate).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'marketplace-detail', displayName: titleText })
    )
    await render(onNavigate.mock.calls[0][0])
    expect(container.scrollTop).toBe(0)
    expect(container.querySelector('[data-slot="skill-marketplace-detail"]')).not.toBeNull()
    expect(container.textContent).toContain('Updates require confirmation.')
    await render({ kind: 'marketplace' })
    expect(container.querySelectorAll('[data-slot="skill-marketplace-card"]')).toHaveLength(40)
    expect(container.scrollTop).toBe(840)
    expect(
      container.querySelector('[data-slot="skill-marketplace-card"] button')?.textContent
    ).toBe(titleText)
  })

  it('resets the loaded count when filtering and exposes an empty search result', async () => {
    await act(async () =>
      root.render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    )
    const button = (label: string): HTMLButtonElement | undefined =>
      [...container.querySelectorAll('button')].find((el) => el.textContent?.startsWith(label))
    await act(async () => button('Load more')?.click())
    await clickCategoryChip('Academic writing')
    expect(container.querySelectorAll('[data-slot="skill-marketplace-card"]')).toHaveLength(36)
    expect(button('Load more')).toBeDefined()
    expect(
      [...container.querySelectorAll('[data-slot="skill-marketplace-card"]')].every((card) =>
        card.textContent?.includes('Skill')
      )
    ).toBe(true)
    const input = container.querySelector('input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        input,
        'no-such-skill-xyz'
      )
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(container.querySelectorAll('[data-slot="skill-marketplace-card"]')).toHaveLength(0)
    expect(container.textContent).toContain('No skills match your search.')
    expect(button('Load more')).toBeUndefined()
  })

  it('shows evidence only when provided and keeps source and publisher separate', async () => {
    await act(async () =>
      root.render(
        <SkillMarketplace
          view={{
            kind: 'marketplace-detail',
            id: 'abstract-trimmer',
            snapshotId: marketplaceCatalog.snapshotId,
            displayName: 'Example'
          }}
          onNavigate={vi.fn()}
        />
      )
    )
    const score = container.querySelector(
      '[data-slot="skill-marketplace-detail"] header [data-slot="skill-marketplace-score"]'
    )
    expect(score?.textContent).toBe('85/100')
    const categoryBadge = container.querySelector(
      '[data-slot="skill-marketplace-detail-category"]'
    )!
    expect(categoryBadge.textContent).toBe('Academic writing')
    expect(score?.getAttribute('aria-label')).toBe('Upstream self-assessment 85/100')
    expect(
      container.querySelector('[data-slot="skill-marketplace-assessment"] summary')?.textContent
    ).toBe('Assessment report')
    expect(container.textContent).not.toContain('Inclusion tier')
    expect(container.textContent).toContain('83.6/100')
    expect(container.textContent).not.toContain('Assessed Skill version')
    const sourceTable = container.querySelector('[data-slot="skill-marketplace-sources"] dl')!
    const assessmentTable = container.querySelector(
      '[data-slot="skill-marketplace-assessment"] dl'
    )!
    expect(assessmentTable.className).toBe(sourceTable.className)
    expect([...assessmentTable.querySelectorAll('dt')].map((node) => node.textContent)).toContain(
      'Dynamic score'
    )
    expect(assessmentTable.querySelector('dt')?.nextElementSibling?.tagName).toBe('DD')
    const links = [...container.querySelectorAll('a')].map((a) => a.href)
    expect(links).toContain('https://aipoch.com/agent-skills')
    expect(links).toContain('https://github.com/aipoch/openscience-skill-marketplace')
    expect(links.some((url) => url.includes('/Academic%20Writing/abstract-trimmer'))).toBe(true)
    expect(container.textContent).toContain('License evidence')
    detail.mockResolvedValueOnce({
      ok: true,
      value: { ...marketplaceDetail, entry: { ...marketplaceEntry, evaluation: undefined } }
    })
    await act(async () =>
      root.render(
        <SkillMarketplace
          view={{
            kind: 'marketplace-detail',
            id: 'unscored',
            displayName: 'Example',
            snapshotId: marketplaceCatalog.snapshotId
          }}
          onNavigate={vi.fn()}
        />
      )
    )
    expect(container.querySelector('[data-slot="skill-marketplace-assessment"]')).toBeNull()
    expect(container.querySelector('[data-slot="skill-marketplace-score"]')).toBeNull()
  })
})

describe('Skill Marketplace multi-source management', () => {
  it('supports adding a preset source, switching sources, remote search & Load more, detail metadata, and removal', async () => {
    const skillHubSource = {
      id: 'skillhub-abc',
      kind: 'skillhub' as const,
      name: 'SkillHub CN',
      url: 'https://api.skillhub.cn',
      trust: 'user-approved' as const,
      removable: true,
      remoteSearch: true,
      supportsBatch: false
    }
    const officialSource = {
      id: 'official',
      kind: 'official' as const,
      name: 'Open-Science Official',
      url: 'https://statics.aipoch.com/open-science/skill-marketplace/v1/marketplace.json',
      trust: 'official' as const,
      removable: false,
      remoteSearch: false,
      supportsBatch: true
    }
    let configured: SkillMarketplaceSourceView[] = [officialSource]
    const listSources = vi.fn().mockImplementation(async () => [...configured])
    const inspectSource = vi.fn().mockResolvedValue({
      candidateToken: '11111111-1111-4111-8111-111111111111',
      kind: 'skillhub',
      name: 'SkillHub',
      url: 'https://api.skillhub.cn',
      trust: 'user-approved',
      skillCount: 120
    })
    const addSource = vi.fn().mockImplementation(async ({ name }: { name?: string }) => {
      const created = { ...skillHubSource, name: name || 'SkillHub' }
      configured = [officialSource, created]
      return created
    })
    const removeSource = vi.fn().mockImplementation(async ({ sourceId }) => {
      configured = configured.filter((s) => s.id !== sourceId)
      return true
    })

    const hubEntry1 = {
      ...marketplaceEntry,
      id: 'bio-finder',
      skillName: 'bio-finder',
      sourceId: skillHubSource.id,
      sourceKind: 'skillhub' as const,
      sourceName: 'SkillHub CN',
      displayName: 'Bio Finder',
      summary: 'Find bio tools',
      version: '1.2.0',
      stats: { downloads: 420, stars: 19 },
      providedBySpecialist: { id: 'bio-spec', displayName: 'Bio Specialist', version: '2.0.0' }
    }
    const hubEntry2 = {
      ...hubEntry1,
      id: 'seq-qc',
      skillName: 'seq-qc',
      displayName: 'Seq QC',
      summary: 'Quality control'
    }

    let loadMoreAttempts = 0
    list.mockImplementation(
      async (request?: { sourceId?: string; page?: number; query?: string }) => {
        if (request?.sourceId === skillHubSource.id) {
          if ((request.page ?? 1) === 2) {
            loadMoreAttempts += 1
            if (loadMoreAttempts === 1) return { ok: false, error: 'network' }
            return {
              ok: true,
              value: {
                snapshotId: 'b'.repeat(64),
                revision: 'b'.repeat(64),
                sourceId: skillHubSource.id,
                entries: [hubEntry2],
                installations: { 'seq-qc': { kind: 'not-installed' } },
                pagination: { page: 2, pageSize: 36, total: 2, hasMore: false }
              }
            }
          }
          return {
            ok: true,
            value: {
              snapshotId: 'a'.repeat(64),
              revision: 'a'.repeat(64),
              sourceId: skillHubSource.id,
              entries: [hubEntry1],
              installations: { 'bio-finder': { kind: 'not-installed' } },
              categories: [{ id: 'bio', label: 'Bioinformatics' }],
              sortOptions: [{ id: 'downloads', labelKey: 'Most downloaded' }],
              pagination: { page: 1, pageSize: 36, total: 2, hasMore: true }
            }
          }
        }
        return { ok: true, value: { ...marketplaceCatalog, entries: entries.slice(0, 2) } }
      }
    )

    detail.mockResolvedValue({
      ok: true,
      value: {
        entry: hubEntry1,
        licenseEvidence: [],
        installation: { kind: 'not-installed' },
        readmeMarkdown: '# Bio Finder Guide\n\nDetailed docs.',
        files: ['SKILL.md', 'references/api.md'],
        securityAudits: [{ provider: 'keen', status: 'pass', summary: 'No issues found' }],
        sourceUrl: 'https://api.skillhub.cn',
        sourceTrust: 'user-approved'
      }
    })

    vi.stubGlobal('api', {
      settings: {
        listSkillMarketplace: list,
        getSkillMarketplaceDetail: detail,
        installSkillMarketplace: install,
        getSkillMarketplaceBatch: vi.fn().mockResolvedValue(null),
        startSkillMarketplaceBatch: vi.fn(),
        stopSkillMarketplaceBatch: vi.fn(),
        deleteSkill: remove,
        setSkillEnabled: toggle,
        listSkillMarketplaceSources: listSources,
        inspectSkillMarketplaceSource: inspectSource,
        addSkillMarketplaceSource: addSource,
        removeSkillMarketplaceSource: removeSource
      }
    })

    const onNavigate = vi.fn()
    const renderView = async (view: SkillMarketplaceView): Promise<void> => {
      await act(async () => {
        root.render(
          <SkillMarketplace
            view={view}
            onNavigate={onNavigate}
            renderAddAction={(onAddSource) =>
              onAddSource && <button onClick={onAddSource}>Add source</button>
            }
          />
        )
      })
    }

    await renderView({ kind: 'marketplace' })
    expect(listSources).toHaveBeenCalledOnce()

    // Clicking Manage sources navigates to marketplace-sources drawer
    const sourcesButton = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Manage sources'
    )!
    expect(sourcesButton).toBeTruthy()
    await act(async () => sourcesButton.click())
    expect(onNavigate).toHaveBeenCalledWith({ kind: 'marketplace-sources' })

    await renderView({ kind: 'marketplace-sources' })
    const dialog = document.body.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('Open-Science Official')
    expect(dialog.textContent).not.toContain('Add source')
    expect(dialog.textContent).not.toContain('Recommended sources')
    await renderView({ kind: 'marketplace' })
    const addSourceBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Add source'
    )!
    await act(async () => addSourceBtn.click())
    const addModal = document.body.querySelector(
      '[data-slot="skill-marketplace-add-source-dialog"]'
    )!
    expect(addModal).not.toBeNull()
    expect(dialog.contains(addModal)).toBe(false)
    expect(addModal.querySelector('#skill-marketplace-source-form')).not.toBeNull()

    const cancelAddBtn = [...addModal.querySelectorAll('button')].find(
      (b) => b.textContent === 'Cancel'
    )!
    await act(async () => cancelAddBtn.click())
    expect(
      document.body.querySelector('[data-slot="skill-marketplace-add-source-dialog"]')
    ).toBeNull()
    expect(document.body.contains(dialog)).toBe(false)
    await act(async () => addSourceBtn.click())

    const token = document.querySelector<HTMLInputElement>('[aria-label="Optional API token"]')!
    const url = document.querySelector<HTMLInputElement>('#skill-marketplace-source-url')!
    await act(async () => {
      fireEvent.change(url, { target: { value: 'https://example.org/private.json' } })
      fireEvent.change(token, { target: { value: 'test-private-token' } })
    })
    expect(token.value).toBe('test-private-token')
    await act(async () => {
      fireEvent.change(url, { target: { value: 'https://example.net/catalog.json' } })
    })
    expect(token.value).toBe('')
    await act(async () => {
      fireEvent.change(token, { target: { value: 'test-other-token' } })
    })
    expect(token.value).toBe('test-other-token')
    const skillHubPreset = [
      ...document.querySelectorAll<HTMLButtonElement>('#skill-marketplace-source-form button')
    ].find((b) => b.textContent?.includes('SkillHub'))!
    expect(skillHubPreset).toBeUndefined()
    await act(async () => {
      fireEvent.change(url, { target: { value: 'https://api.skillhub.cn' } })
      const inspect = document.querySelector<HTMLButtonElement>(
        '[data-slot="skill-marketplace-add-source-dialog"] button[type="submit"]'
      )!
      inspect.click()
    })
    expect(token.value).toBe('')
    expect(inspectSource).toHaveBeenCalledExactlyOnceWith({ url: 'https://api.skillhub.cn' })
    const presetModal = document.body.querySelector(
      '[data-slot="skill-marketplace-add-source-dialog"]'
    )!
    expect(presetModal).not.toBeNull()

    const nameInput = presetModal.querySelector<HTMLInputElement>('#skill-marketplace-source-name')!
    await act(async () => {
      fireEvent.change(nameInput, { target: { value: 'SkillHub CN' } })
    })
    const trustBtn = [...presetModal.querySelectorAll('button')].find(
      (b) => b.textContent === 'Trust and add source'
    )!
    await act(async () => trustBtn.click())
    expect(addSource).toHaveBeenCalledWith({
      candidateToken: '11111111-1111-4111-8111-111111111111',
      name: 'SkillHub CN'
    })

    await renderView({ kind: 'marketplace' })
    expect(container.textContent).toContain('Bio Finder')

    const search = container.querySelector<HTMLInputElement>('[aria-label="Search skills"]')!
    await act(async () => {
      fireEvent.change(search, { target: { value: 'bio' } })
    })
    const submit = search.form!.querySelector<HTMLButtonElement>('button[type="submit"]')!
    expect(submit.textContent).toBe('Search')
    await act(async () => submit.click())
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ query: 'bio', page: 1 }))
    expect(document.activeElement).toBe(
      container.querySelector('[data-slot="skill-marketplace-meta-bar"]')
    )

    // Page 2 network failure keeps Page 1 card and allows retry
    const loadMoreBtn = (): HTMLButtonElement =>
      [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Load more'))!
    await act(async () => loadMoreBtn().click())
    expect(container.textContent).toContain('Bio Finder')
    expect(container.querySelector('[role="alert"]')).not.toBeNull()

    await act(async () => loadMoreBtn().click())
    expect(container.textContent).toContain('Bio Finder')
    expect(container.textContent).toContain('Seq QC')

    // Detail view renders README, files, security checks, and specialist badge
    await renderView({
      kind: 'marketplace-detail',
      id: 'bio-finder',
      displayName: 'Bio Finder',
      snapshotId: 'b'.repeat(64),
      sourceId: skillHubSource.id
    })
    expect(detail).toHaveBeenCalledWith({
      id: 'bio-finder',
      snapshotId: 'b'.repeat(64),
      sourceId: skillHubSource.id
    })
    expect(container.textContent).toContain('Bio Finder Guide')
    expect(container.textContent).toContain('references/api.md')
    expect(container.textContent).toContain('Security checks')
    expect(container.textContent).toContain('No issues found')
    expect(container.textContent).toContain('Provided by Specialist: Bio Specialist (2.0.0)')

    // Removing the subscribed source confirms via AlertDialog
    await renderView({ kind: 'marketplace-sources' })
    const removeIconBtn = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove SkillHub CN"]'
    )!
    await act(async () => removeIconBtn.click())
    const confirmRemoveBtn = [...document.body.querySelectorAll('button')].find(
      (b) => b.textContent === 'Remove source'
    )!
    await act(async () => confirmRemoveBtn.click())
    expect(removeSource).toHaveBeenCalledWith({ sourceId: skillHubSource.id })
  })

  it.each([true, false])(
    'keeps read-only source browsing without management (remote stubs: %s)',
    async (remote) => {
      const listSources = vi.fn().mockResolvedValue([
        { id: 'official', kind: 'official', name: 'Official' },
        { id: 'github-1', kind: 'github', name: 'Read-only catalog' }
      ])
      const settings = {
        ...window.api.settings,
        listSkillMarketplaceSources: listSources,
        inspectSkillMarketplaceSource: vi.fn(),
        addSkillMarketplaceSource: vi.fn(),
        removeSkillMarketplaceSource: remote ? vi.fn() : undefined
      }
      vi.stubGlobal('api', { settings })
      const attr = 'data-open-science-web-events'
      const previous = document.documentElement.getAttribute(attr)
      if (remote) document.documentElement.setAttribute(attr, 'true')
      try {
        await act(async () => {
          root.render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
        })
        expect(listSources).toHaveBeenCalled()
        await select('Marketplace source', 'Read-only catalog')
        expect(container.querySelector('[aria-label="Marketplace source"]')?.textContent).toBe(
          'Read-only catalog'
        )
        expect(container.textContent).not.toContain('Manage sources')
        await act(async () => {
          root.render(
            <SkillMarketplace view={{ kind: 'marketplace-sources' }} onNavigate={vi.fn()} />
          )
        })
        expect(document.body.querySelector('[role="dialog"]')).toBeNull()
      } finally {
        if (previous === null) document.documentElement.removeAttribute(attr)
        else document.documentElement.setAttribute(attr, previous)
      }
    }
  )

  it('switches sources from a dropdown and keeps filters alongside search above the result count', async () => {
    const officialSource: SkillMarketplaceSourceView = {
      id: 'official',
      kind: 'official',
      name: 'Open-Science Official',
      url: 'https://statics.aipoch.com/open-science/skill-marketplace/v1/marketplace.json',
      trust: 'official',
      removable: false,
      remoteSearch: false,
      supportsBatch: true
    }
    const subscribedList: SkillMarketplaceSourceView[] = Array.from({ length: 6 }, (_, index) => ({
      id: `github-${index + 1}`,
      kind: index % 2 === 0 ? 'github' : 'skillhub',
      name: `Custom Source ${index + 1}`,
      url: `https://github.com/org/skills-${index + 1}`,
      trust: 'user-approved',
      removable: true,
      remoteSearch: false,
      supportsBatch: false
    }))
    const entryA: SkillMarketplaceEntry = {
      ...marketplaceEntry,
      id: 'stats-skill',
      displayName: 'Stats Skill',
      category: 'Data Analysis',
      version: '2.4.0',
      stats: { downloads: 1250, stars: 84 }
    }
    const entryB: SkillMarketplaceEntry = {
      ...marketplaceEntry,
      id: 'writing-skill',
      displayName: 'Writing Skill',
      category: 'Academic Writing',
      version: '1.1.0'
    }
    list.mockImplementation(async (request?: { sourceId?: string }) => ({
      ok: true,
      value: {
        ...marketplaceCatalog,
        ...(request?.sourceId ? { sourceId: request.sourceId } : {}),
        entries: [entryA, entryB],
        installations: { 'stats-skill': { kind: 'not-installed' } }
      }
    }))
    vi.stubGlobal('api', {
      settings: {
        listSkillMarketplace: list,
        getSkillMarketplaceDetail: detail,
        installSkillMarketplace: install,
        getSkillMarketplaceBatch: vi.fn().mockResolvedValue(null),
        startSkillMarketplaceBatch: vi.fn(),
        stopSkillMarketplaceBatch: vi.fn(),
        deleteSkill: remove,
        setSkillEnabled: toggle,
        listSkillMarketplaceSources: vi.fn().mockResolvedValue([officialSource, ...subscribedList]),
        inspectSkillMarketplaceSource: vi.fn(),
        addSkillMarketplaceSource: vi.fn(),
        removeSkillMarketplaceSource: vi.fn()
      }
    })

    await act(async () => {
      root.render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={vi.fn()} />)
    })

    const sourceSelect = container.querySelector(
      '[role="combobox"][aria-label="Marketplace source"]'
    )!
    expect(sourceSelect.textContent).toBe('Official')
    expect(container.textContent).toContain('Manage sources')
    expect(container.querySelector('[role="combobox"][aria-label="Category"]')).toBeNull()
    await select('Marketplace source', 'Custom Source 6')
    expect(sourceSelect.textContent).toBe('Custom Source 6')
    expect(container.querySelector('[aria-label="More actions"]')).toBeNull()
    expect(container.textContent).not.toContain('Select multiple')
    expect(container.textContent).toContain('Manage sources')
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ sourceId: 'github-6' }))

    const searchRow = container.querySelector('[data-slot="skill-marketplace-search-row"]')!
    const header = container.querySelector('[data-slot="resource-catalog-header"]')!
    const sourceBar = container.querySelector('[data-slot="skill-marketplace-source-bar"]')!
    const browseBar = container.querySelector('[data-slot="skill-marketplace-browse-bar"]')!
    const searchInput = container.querySelector('[aria-label="Search skills"]')!
    const refreshButton = container.querySelector('[aria-label="Refresh"]')!
    const categoryBar = container.querySelector('[data-slot="skill-marketplace-category-bar"]')!
    const metaBar = container.querySelector('[data-slot="skill-marketplace-meta-bar"]')!
    const firstCard = container.querySelector('[data-slot="skill-marketplace-card"]')!
    expect(header.contains(sourceBar)).toBe(true)
    expect(header.contains(browseBar)).toBe(false)
    expect(browseBar.contains(categoryBar)).toBe(true)
    expect(browseBar.contains(searchInput)).toBe(true)
    expect(browseBar.contains(refreshButton)).toBe(true)
    expect(
      sourceBar.compareDocumentPosition(categoryBar) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(
      sourceBar.compareDocumentPosition(refreshButton) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(
      categoryBar.compareDocumentPosition(searchInput) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(
      searchInput.compareDocumentPosition(metaBar) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(
      metaBar.compareDocumentPosition(firstCard) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(metaBar.textContent).toContain('Results: 2 / 2')
    expect(metaBar.textContent).not.toContain('Custom Source 6')
    expect(searchRow.contains(searchInput)).toBe(true)
    expect(searchRow.contains(refreshButton)).toBe(true)
    expect(
      searchRow.querySelector('[role="combobox"][aria-label="Installation status"]')
    ).not.toBeNull()
    expect(searchRow.querySelector('[role="combobox"][aria-label="Sort by"]')).not.toBeNull()

    // Clicking a Category chip filters cards, updates meta-bar count, and exposes Reset filters.
    const dataChip = [...categoryBar.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Data analysis')
    )!
    await act(async () => dataChip.click())
    expect(container.querySelectorAll('[data-slot="skill-marketplace-card"]')).toHaveLength(1)
    expect(container.querySelector('[data-skill-id="stats-skill"]')).not.toBeNull()
    expect(dataChip.getAttribute('aria-pressed')).toBe('true')
    expect(metaBar.textContent).toContain('Results: 1 / 2')
    expect(
      [...searchRow.querySelectorAll('button')].some((b) => b.textContent === 'Reset filters')
    ).toBe(true)

    // Card metadata strip shows monospace version pill, formatted stats, and active source badge.
    const metaStrip = container.querySelector(
      '[data-skill-id="stats-skill"] [data-slot="skill-marketplace-card-meta"]'
    )!
    expect(metaStrip.textContent).toContain('v2.4.0')
    expect(metaStrip.textContent).toContain('84')
    expect(metaStrip.textContent).toContain('Custom Source 6')
  })
})

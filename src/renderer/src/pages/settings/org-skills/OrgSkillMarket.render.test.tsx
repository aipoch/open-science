// @vitest-environment jsdom
import { act } from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSettingsStore } from '@/stores/settings-store'
import { marketplaceCatalog } from '../../../../../shared/__fixtures__/skill-marketplace'
import type { OrgSkill, OrgSkillCategory, OrgSkillsRequest } from '../../../../../shared/org-skills'
import { SkillMarketplace } from '../SkillMarketplace'
import { OrgSkillProvider, OrgSkillShareDialog } from './OrgSkillProvider'
import { useOrgSkillContext } from './org-skill-api'

const categories: OrgSkillCategory[] = [
  {
    value: 'Tenant code',
    label: 'Tenant label',
    labels: { en: 'Tenant localized' },
    enabled: true,
    is_default: false
  },
  { value: 'Stopped code', label: 'Stopped label', labels: {}, enabled: false, is_default: false },
  { value: 'Default code', label: '', enabled: true, is_default: true }
]
const skill: OrgSkill = {
  id: 'skl_example',
  skill_name: 'example-skill',
  display_name: 'Shared Skill',
  code: 'ABCD1234',
  version: '2.5.9',
  size_bytes: 1024,
  sha256: 'a'.repeat(64),
  content_sha256: 'b'.repeat(64),
  descriptor_sha256: 'c'.repeat(64),
  updated_at: '2026-11-30T12:00:00Z',
  created_at: '2026-11-30T12:00:00Z',
  description: 'Example description',
  category: 'Stopped code',
  changelog: '',
  owner: { display_name: 'Researcher', id: 'user_one' },
  can_update: true,
  can_delete: true,
  summary: { file_count: 1, total_bytes: 64, has_scripts: true, author: '', license: 'MIT' }
}
const signedIn = {
  state: 'authenticated',
  serverUrl: 'https://lab.example.test',
  accountId: 'user_one',
  orgId: 'org_one'
} as const
const ok = <T,>(value: T): { ok: true; value: T } => ({ ok: true as const, value })
const organizationSkill = vi.fn()

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  useSettingsStore.setState({ lab: signedIn, skills: [] })
  vi.stubGlobal('api', {
    settings: {
      organizationSkill,
      listSkillMarketplace: vi.fn(async () => ok(marketplaceCatalog)),
      getSkillMarketplaceBatch: vi.fn(async () => null)
    }
  })
})

afterEach(() => {
  cleanup()
  organizationSkill.mockReset()
  vi.unstubAllGlobals()
  useSettingsStore.setState({ lab: undefined })
})

describe('Organization Skill marketplace', () => {
  it('shows all visible classifications, including disabled ones, and clears them on a Lab switch', async () => {
    organizationSkill.mockImplementation(async (request: OrgSkillsRequest) => {
      if (request.action === 'categories') return ok(categories)
      if (request.action === 'list')
        return ok({
          items: [skill],
          page: request.page,
          page_size: 20,
          total: 1,
          statuses: { [skill.id]: { kind: 'available' } }
        })
      if (request.action === 'detail')
        return ok({
          status: { kind: 'available' },
          skill: {
            ...skill,
            original_filename: 'skill.zip',
            summary: {
              ...skill.summary,
              files: [{ path: 'SKILL.md', size_bytes: 64 }],
              skill_md_preview: '# Safe preview\n\n<iframe src="https://example.test"></iframe>',
              preview_truncated: false,
              files_truncated: false
            }
          }
        })
      throw new Error('unexpected request')
    })
    render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={() => undefined} />)
    expect(screen.getByRole('button', { name: 'Official' }).getAttribute('aria-pressed')).toBe(
      'true'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Organization' }))
    const category = screen.getByRole('combobox', { name: 'Category' })
    await waitFor(() =>
      expect(organizationSkill).toHaveBeenCalledWith({ action: 'categories' }, expect.any(String))
    )
    fireEvent.keyDown(category, { key: 'ArrowDown' })
    const stoppedOption = await screen.findByRole('option', { name: 'Stopped label' })
    expect(screen.getByRole('option', { name: 'Tenant localized' })).toBeTruthy()
    expect(screen.getByRole('option', { name: 'Default code' })).toBeTruthy()
    fireEvent.click(stoppedOption)
    await waitFor(() =>
      expect(organizationSkill).toHaveBeenCalledWith(
        { action: 'list', q: '', category: 'Stopped code', page: 1 },
        expect.any(String)
      )
    )
    fireEvent.click(await screen.findByRole('button', { name: 'View details' }))
    expect(await screen.findByRole('heading', { name: 'Safe preview' })).toBeTruthy()
    expect(document.querySelector('iframe')).toBeNull()
    await act(async () => useSettingsStore.setState({ lab: { ...signedIn, orgId: 'org_two' } }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('button', { name: 'Official' }).getAttribute('aria-pressed')).toBe(
      'true'
    )
    expect(screen.queryByRole('option', { name: 'Stopped label' })).toBeNull()
  })

  it.each([false, true])(
    'uses enabled categories and preserves only the original disabled category (update=%s)',
    async (update) => {
      const token = '11223344-1122-4222-8222-112233445566'
      organizationSkill.mockImplementation(async (request: OrgSkillsRequest) => {
        if (request.action === 'prepare')
          return ok({
            token,
            skillName: skill.skill_name,
            displayName: 'Local title',
            description: 'Local description',
            fileCount: 1,
            sizeBytes: 1024,
            unpackedBytes: 2048,
            hasScripts: true,
            existing: update ? skill : undefined
          })
        if (request.action === 'categories') return ok(categories)
        if (request.action === 'publish') return ok({ skill })
        if (request.action === 'cancel') return ok(true)
        throw new Error('unexpected request')
      })
      render(
        <OrgSkillShareDialog
          localId="personal-example-skill"
          onPublished={() => undefined}
          onClose={() => undefined}
        />
      )
      const dialog = await screen.findByRole('dialog')
      const category = await within(dialog).findByRole('combobox', {
        name: 'Category'
      })
      expect(category.textContent).toBe(update ? 'Stopped label' : 'Default code')
      fireEvent.keyDown(category, { key: 'ArrowDown' })
      expect((await screen.findAllByRole('option')).map((option) => option.textContent)).toEqual(
        update
          ? ['Tenant localized', 'Stopped label', 'Default code']
          : ['Organization default', 'Tenant localized', 'Default code']
      )
      fireEvent.keyDown(category, { key: 'Escape' })
      const submit = within(dialog).getByRole<HTMLButtonElement>('button', {
        name: update ? 'Update in organization' : 'Share to organization'
      })
      expect(submit.disabled).toBe(true)
      fireEvent.click(within(dialog).getByRole('checkbox'))
      expect(submit.disabled).toBe(false)
      fireEvent.click(submit)
      await waitFor(() =>
        expect(organizationSkill).toHaveBeenCalledWith(
          expect.objectContaining({
            action: 'publish',
            token,
            confirmed: true,
            fields: expect.objectContaining({
              category: update ? 'Stopped code' : 'Default code',
              version: update ? '2.5.10' : '1.0.0'
            })
          }),
          expect.any(String)
        )
      )
    }
  )

  it('supports batch-installing available organization Skills sequentially', async () => {
    organizationSkill.mockImplementation(async (request: OrgSkillsRequest) => {
      if (request.action === 'categories') return ok(categories)
      if (request.action === 'list')
        return ok({
          items: [skill],
          page: request.page,
          page_size: 20,
          total: 1,
          statuses: { [skill.id]: { kind: 'available' } }
        })
      if (request.action === 'install') return ok({ id: 'imported-example-skill' })
      throw new Error('unexpected request')
    })
    render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={() => undefined} />)
    fireEvent.click(screen.getByRole('button', { name: 'Organization' }))
    expect(await screen.findByRole('button', { name: 'Install' })).toBeTruthy()
    fireEvent.pointerDown(screen.getByRole('button', { name: 'More actions' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Batch manage' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Shared Skill' }))
    fireEvent.click(screen.getByRole('button', { name: 'Install selected' }))
    await waitFor(() =>
      expect(organizationSkill).toHaveBeenCalledWith(
        {
          action: 'install',
          id: skill.id,
          descriptor: skill.descriptor_sha256
        },
        expect.any(String)
      )
    )
    expect(await screen.findByText('Batch complete')).toBeTruthy()
  })

  it('opens Skill details on two successive update clicks while marketplace stays mounted', async () => {
    const detail = {
      ...skill,
      original_filename: 'example-skill.zip',
      summary: {
        ...skill.summary,
        files: [{ path: 'SKILL.md', size_bytes: 12 }],
        files_truncated: false,
        skill_md_preview: '# Example Skill',
        preview_truncated: false,
        declared_version: '1.0.0'
      }
    }
    organizationSkill.mockImplementation(async (request: OrgSkillsRequest) => {
      if (request.action === 'local') return ok({})
      if (request.action === 'categories') return ok(categories)
      if (request.action === 'list')
        return ok({
          items: [skill],
          page: request.page,
          page_size: 20,
          total: 1,
          statuses: { [skill.id]: { kind: 'update', offeredVersion: '1.0.0', remoteId: skill.id } }
        })
      if (request.action === 'detail')
        return ok({
          skill: detail,
          status: { kind: 'update', offeredVersion: '1.0.0', remoteId: skill.id }
        })
      throw new Error('unexpected request')
    })

    const Trigger = (): React.JSX.Element => {
      const { openOrganizationMarket } = useOrgSkillContext()
      return (
        <button type="button" onClick={() => openOrganizationMarket?.(skill.id)}>
          Jump to update
        </button>
      )
    }

    render(
      <OrgSkillProvider active>
        <Trigger />
        <SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={() => undefined} />
      </OrgSkillProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Jump to update' }))
    expect(await screen.findByRole('dialog')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0])
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    fireEvent.click(screen.getByRole('button', { name: 'Jump to update' }))
    expect(await screen.findByRole('dialog')).toBeTruthy()
  })

  it('refreshes retained organization cards when installed skills change and locks Official switch during active batch', async () => {
    let resolveInstall!: () => void
    let listCalls = 0
    organizationSkill.mockImplementation(async (request: OrgSkillsRequest) => {
      if (request.action === 'categories') return ok(categories)
      if (request.action === 'list') {
        listCalls += 1
        return ok({
          items: [skill],
          page: request.page,
          page_size: 20,
          total: 1,
          statuses: {
            [skill.id]:
              listCalls === 1
                ? { kind: 'installed', localId: 'imported-example-skill' }
                : { kind: 'available' }
          }
        })
      }
      if (request.action === 'install') {
        await new Promise<void>((resolve) => {
          resolveInstall = resolve
        })
        return ok({ id: 'imported-example-skill' })
      }
      throw new Error('unexpected request')
    })

    useSettingsStore.setState({
      lab: signedIn,
      skills: [
        {
          id: 'imported-example-skill',
          name: 'example-skill',
          displayName: 'Shared Skill',
          description: '',
          source: 'imported',
          enabled: true,
          available: true
        }
      ] as ReturnType<typeof useSettingsStore.getState>['skills']
    })

    render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={() => undefined} />)
    fireEvent.click(screen.getByRole('button', { name: 'Organization' }))
    expect(await screen.findByRole('button', { name: 'Installed / Personal' })).toBeTruthy()

    // Uninstalling the skill updates the settings store and refreshes retained org cards.
    await act(async () => {
      useSettingsStore.setState({ skills: [] })
    })
    expect(await screen.findByRole('button', { name: 'Install' })).toBeTruthy()

    // Starting a batch install disables switching to Official until the batch settles.
    fireEvent.pointerDown(screen.getByRole('button', { name: 'More actions' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Batch manage' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Shared Skill' }))
    fireEvent.click(screen.getByRole('button', { name: 'Install selected' }))

    await waitFor(() =>
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Official' }).disabled).toBe(
        true
      )
    )
    await act(async () => {
      resolveInstall()
    })
    expect(await screen.findByText('Batch complete')).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Official' }).disabled).toBe(false)
  })

  it('retries a failed Load more page while preserving previously loaded items', async () => {
    const secondSkill: OrgSkill = {
      ...skill,
      id: 'skl_second',
      skill_name: 'second-skill',
      display_name: 'Second Skill',
      code: 'WXYZ5678'
    }
    let page2Attempts = 0
    organizationSkill.mockImplementation(async (request: OrgSkillsRequest) => {
      if (request.action === 'categories') return ok(categories)
      if (request.action === 'list') {
        if (request.page === 1)
          return ok({
            items: [skill],
            page: 1,
            page_size: 1,
            total: 2,
            statuses: { [skill.id]: { kind: 'available' } }
          })
        page2Attempts += 1
        if (page2Attempts === 1) return { ok: false, error: 'network' }
        return ok({
          items: [secondSkill],
          page: 2,
          page_size: 1,
          total: 2,
          statuses: { [secondSkill.id]: { kind: 'available' } }
        })
      }
      throw new Error('unexpected request')
    })

    render(<SkillMarketplace view={{ kind: 'marketplace' }} onNavigate={() => undefined} />)
    fireEvent.click(screen.getByRole('button', { name: 'Organization' }))
    expect(await screen.findByText('Shared Skill')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(screen.getByText('Shared Skill')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    expect(await screen.findByText('Second Skill')).toBeTruthy()
    expect(screen.getByText('Shared Skill')).toBeTruthy()
    expect(page2Attempts).toBe(2)
  })
})

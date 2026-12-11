import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@/i18n'
import { importAttachedSkills } from './import-attached-skills'
import { importAttachedSpecialist } from './import-attached-specialist'

const api = vi.hoisted(() => ({
  previewSkillZip: vi.fn(),
  importSkillZipBatch: vi.fn(),
  loadSkills: vi.fn(),
  load: vi.fn(),
  uploadSpecialistZip: vi.fn(),
  installPackage: vi.fn(),
  cancelPackage: vi.fn()
}))
vi.mock('@/stores/settings-store', () => ({ useSettingsStore: { getState: () => api } }))
vi.mock('@/stores/specialist-store', () => ({
  useSpecialistStore: { getState: () => ({ integrity: { status: 'ok' }, load: api.load }) }
}))
vi.mock('@/lib/specialist-package-upload', () => ({ uploadSpecialistZip: api.uploadSpecialistZip }))

const file = new File(['archive'], 'attachment.zip')
beforeEach(() => {
  vi.resetAllMocks()
  initI18n('en')
  vi.stubGlobal('window', { api: { specialist: api } })
  api.cancelPackage.mockResolvedValue(undefined)
})
afterEach(() => vi.unstubAllGlobals())

describe('importAttachedSkills', () => {
  it('imports missing entries, skips independently matched local files and preserves conflicting Skills', async () => {
    api.previewSkillZip.mockResolvedValue({
      previews: [
        { subPath: 'local', name: 'local' },
        { subPath: 'new', name: 'new' },
        { subPath: 'modified', name: 'modified', replaceableId: 'imported-modified' }
      ],
      skipped: []
    })
    api.importSkillZipBatch.mockResolvedValue({ results: [{ subPath: 'new', status: 'imported' }] })
    await expect(
      importAttachedSkills(file, new AbortController().signal, [
        { name: 'local', status: 'imported' },
        { name: 'new', status: 'missing' },
        { name: 'modified', status: 'missing' }
      ])
    ).rejects.toMatchObject({
      message: expect.stringContaining('modified'),
      intent: { resource: 'skills', skillId: 'imported-modified' }
    })
    expect(api.importSkillZipBatch).toHaveBeenCalledExactlyOnceWith(btoa('archive'), [
      { subPath: 'new', preserveExisting: true }
    ])
  })

  it('keeps an individual write failure visible and skips already committed entries on retry', async () => {
    const controller = new AbortController()
    const items = [
      { name: 'one', status: 'missing' as const },
      { name: 'two', status: 'missing' as const }
    ]
    const previews = items.map(({ name }) => ({ name, subPath: name }))
    api.previewSkillZip.mockResolvedValueOnce({ previews, skipped: [] }).mockResolvedValueOnce({
      previews: [{ ...previews[0], alreadyImported: true }, previews[1]],
      skipped: []
    })
    api.importSkillZipBatch
      .mockResolvedValueOnce({
        results: [
          { subPath: 'one', status: 'imported' },
          { subPath: 'two', error: 'Disk full' }
        ]
      })
      .mockResolvedValueOnce({ results: [{ subPath: 'two', status: 'imported' }] })
    await expect(importAttachedSkills(file, controller.signal, items)).rejects.toThrow(
      'two: Disk full'
    )
    await importAttachedSkills(file, controller.signal, items)
    expect(api.importSkillZipBatch).toHaveBeenLastCalledWith(btoa('archive'), [
      { subPath: 'two', preserveExisting: true }
    ])
  })
})

describe('importAttachedSpecialist', () => {
  it('releases expired tokens and retries with a fresh preview of the same file', async () => {
    const controller = new AbortController()
    api.uploadSpecialistZip
      .mockResolvedValueOnce({ candidateToken: 'first', diagnostics: [] })
      .mockResolvedValueOnce({ candidateToken: 'second', diagnostics: [] })
    api.installPackage
      .mockResolvedValueOnce({ status: 'failed', code: 'candidate-expired' })
      .mockResolvedValueOnce({ status: 'installed' })
    await expect(importAttachedSpecialist(file, controller.signal)).rejects.toThrow(/expired/)
    await importAttachedSpecialist(file, controller.signal)
    expect(api.cancelPackage).toHaveBeenCalledExactlyOnceWith({ candidateToken: 'first' })
    expect(api.uploadSpecialistZip.mock.calls.map(([archive]) => archive)).toEqual([file, file])
    expect(api.installPackage).toHaveBeenLastCalledWith({ candidateToken: 'second' })
    expect(api.loadSkills).toHaveBeenCalledWith(true)
  })

  it('preserves local Specialist edits and releases the unused candidate', async () => {
    api.uploadSpecialistZip.mockResolvedValue({
      candidateToken: 'candidate',
      diagnostics: [],
      overwrite: { id: 'local' }
    })
    api.installPackage.mockResolvedValue({
      status: 'failed',
      code: 'overwrite-confirmation-required'
    })
    await expect(
      importAttachedSpecialist(file, new AbortController().signal)
    ).rejects.toMatchObject({
      intent: { resource: 'specialists', specialistId: 'local' }
    })
    expect(api.installPackage).toHaveBeenCalledExactlyOnceWith({ candidateToken: 'candidate' })
    expect(api.cancelPackage).toHaveBeenCalledWith({ candidateToken: 'candidate' })
  })

  it('releases a token acquired as its attachment tab closes without starting an installation', async () => {
    const controller = new AbortController()
    api.uploadSpecialistZip.mockImplementation(async () => {
      controller.abort()
      return { candidateToken: 'unused', diagnostics: [] }
    })
    await expect(importAttachedSpecialist(file, controller.signal)).rejects.toMatchObject({
      name: 'AbortError'
    })
    expect(api.installPackage).not.toHaveBeenCalled()
    expect(api.cancelPackage).toHaveBeenCalledWith({ candidateToken: 'unused' })
  })
})

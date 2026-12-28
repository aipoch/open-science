import { expect, it, vi } from 'vitest'
import { buildSkillExportArchive } from './export'
import { buildSkillExportArchive as buildPackageArchive } from '@aipoch/skills/sources'
import type { BundledSkill } from '@aipoch/skills'
import { validateSkillHelper } from './helper-validation'

vi.mock('@aipoch/skills/sources', () => ({ buildSkillExportArchive: vi.fn() }))

it('supplies the host helper validator and storage root to package export', async () => {
  const skill: BundledSkill = {
    id: 'personal-example',
    name: 'example',
    displayName: 'Example',
    description: '',
    source: 'personal',
    updatedAt: '',
    sourceDir: '/unused'
  }
  const archive = { fileName: 'example.zip', archiveBytes: new Uint8Array([1, 2, 3]) }
  vi.mocked(buildPackageArchive).mockResolvedValueOnce(archive)
  await expect(buildSkillExportArchive(skill, '/storage')).resolves.toBe(archive)
  expect(buildPackageArchive).toHaveBeenCalledExactlyOnceWith(
    skill,
    '/storage',
    validateSkillHelper
  )
})

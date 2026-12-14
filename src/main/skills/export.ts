import { buildSkillExportArchive as buildArchive } from '@aipoch/skills/sources'
import { validateSkillHelper } from './helper-validation'

export const buildSkillExportArchive: typeof buildArchive = (skill, storageRoot) =>
  buildArchive(skill, storageRoot, validateSkillHelper)
